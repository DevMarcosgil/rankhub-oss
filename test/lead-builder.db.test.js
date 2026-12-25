// Lead Builder — DB half (migration 917 + tool handler + CRM push).
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_leadbuilder \
//     node scripts/quiet.mjs -- node --test test/lead-builder.db.test.js
// The live fetch itself is NOT exercised here (the engine pipeline is
// pure-tested and the live run is proven separately); this file proves
// the stored spec, the push preview's no-write discipline, and that
// push-crm creates Call List contacts + deals exactly once.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
await import('../src/tools/lead-builder.js');
const { getTool } = await import('../src/tools/registry.js');
const { pushRunToCrm, backfillContactLocations } = await import('../src/tools/lead-builder.js');

const WS = 9901, P = 9902;
const handler = getTool('grow/lead-builder')?.handler;
const ctx = (input) => ({ workspace: { id: WS }, project: { id: P }, user: { id: 7 }, input, req: { body: {}, query: {} } });

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  assert.ok(handler, 'grow/lead-builder handler not registered');
  await resetTables();
});

after(async () => { await closePool(); });

test('migration 917: lead tables exist', async () => {
  const tables = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
  const names = tables.map((r) => r.t);
  for (const t of ['lead_campaigns', 'lead_runs', 'lead_records']) assert.ok(names.includes(t), `${t} missing`);
});

test('create-campaign stores the spec with its cap and quotes before any spend', async () => {
  const view = await handler(ctx({ run: true, action: 'create-campaign', params: { category: 'accountants', geo_label: 'Lexington, KY', cap_usd: 10 } }));
  assert.equal(view.state, 'ok');
  const row = await one('SELECT * FROM lead_campaigns WHERE workspace_id = ? AND project_id = ?', [WS, P]);
  assert.ok(row, 'campaign row stored');
  const spec = typeof row.spec === 'string' ? JSON.parse(row.spec) : row.spec;
  assert.equal(spec.category, 'accountants');
  assert.equal(spec.geo.locationName, 'Lexington,Kentucky,United States', 'location_name derived from the known-state table, not guessed');
  assert.equal(Number(row.cap_micro), 10_000_000);
  const runs = await one('SELECT COUNT(*) AS n FROM lead_runs WHERE campaign_id = ?', [row.id]);
  assert.equal(Number(runs.n), 0, 'creating a campaign runs nothing and spends nothing');
});

test('push preview without run=true writes nothing', async () => {
  const run = await q('INSERT INTO lead_runs (campaign_id, workspace_id, project_id, status) VALUES (1,?,?,?)', [WS, P, 'done']);
  await q(`INSERT INTO lead_records (run_id, campaign_id, workspace_id, project_id, name, phone, segment_key, tags, people, dedupe_key, dedupe_status)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [run.insertId, 1, WS, P, 'Preview Co', '+1 859-555-7777', 'no-website|high|none', '["no-website"]', '[]', 'phone:8595557777', 'new']);
  const view = await handler(ctx({ action: 'push-crm', params: { run_id: run.insertId } }));
  assert.match(view.message, /would become contacts/);
  const contacts = await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id = ?', [WS]);
  assert.equal(Number(contacts.n), 0, 'the preview wrote no contacts');
});

test('push-crm: contacts + Call List deals with tags, exactly once; CRM dupes skipped', async () => {
  const run = await q('INSERT INTO lead_runs (campaign_id, workspace_id, project_id, status) VALUES (1,?,?,?)', [WS, P, 'done']);
  const runId = run.insertId;
  const rec = async (name, phone, key) => (await q(`INSERT INTO lead_records (run_id, campaign_id, workspace_id, project_id, name, phone, segment_key, tags, people, dedupe_key, dedupe_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [runId, 1, WS, P, name, phone, 'no-website|high|none', '["no-website","rating:high"]', '[{"role":"owner","status":"missing","name":"missing","email":"missing","mobile":"missing"}]', key, 'new'])).insertId;
  const r1 = await rec('Acme Accounting', '+1 859-555-0101', 'phone:8595550101');
  await rec('Beta Books', '+1 859-555-0102', 'phone:8595550102');
  // Beta already exists in the CRM under different formatting.
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, source) VALUES (?,?,?,?,?)', [WS, P, 'Beta Books LLC', '8595550102', 'manual']);

  const out = await pushRunToCrm({ workspaceId: WS, projectId: P }, runId);
  assert.equal(out.created, 1, 'only Acme is genuinely new');
  assert.equal(out.skipped, 1, 'Beta is caught by CRM dedupe at push time too');
  const contact = await one("SELECT * FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND source = 'lead-builder'", [WS, P]);
  assert.equal(contact.name, 'Acme Accounting');
  const tags = await q('SELECT tag FROM crm_contact_tags WHERE contact_id = ?', [contact.id]);
  const tagSet = new Set(tags.map((t) => t.tag));
  assert.ok(tagSet.has('lead-builder') && tagSet.has('not-outreach-ready') && tagSet.has('no-website') && tagSet.has('role:owner'), 'segment × role tags land on the contact');
  const opp = await one('SELECT * FROM crm_opportunities WHERE contact_id = ?', [contact.id]);
  assert.ok(opp, 'a deal was created');
  const pipe = await one('SELECT name FROM crm_pipelines WHERE id = (SELECT pipeline_id FROM crm_stages WHERE id = ?)', [opp.stage_id]);
  assert.equal(pipe.name, 'Call List');
  const stored = await one('SELECT crm_contact_id FROM lead_records WHERE id = ?', [r1]);
  assert.equal(Number(stored.crm_contact_id), Number(contact.id));

  const again = await pushRunToCrm({ workspaceId: WS, projectId: P }, runId);
  assert.equal(again.created, 0, 'a re-push creates nothing twice');
});

// ---- Location flow (Dec 24, 2026): push parses city/state from the lead
// record's address; the backfill action repairs already-pushed contacts.
// The GTM waterfall's DataForSEO tier keys on contact city/state, and the
// 161 pushed contacts were born with both empty.

const P3 = 9903; // backfill tests live in their own project: the scan is project-wide
const ctx3 = (input) => ({ workspace: { id: WS }, project: { id: P3 }, user: { id: 7 }, input, req: { body: {}, query: {} } });

async function seedRecord(runId, projectId, { name, phone, address = '', key }) {
  const r = await q(`INSERT INTO lead_records (run_id, campaign_id, workspace_id, project_id, name, phone, address, segment_key, tags, people, dedupe_key, dedupe_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [runId, 1, WS, projectId, name, phone, address, 'no-website|high|none', '["no-website"]', '[]', key, 'new']);
  return r.insertId;
}

test('push-crm: a parseable address lands city/state on the new contact', async () => {
  const run = await q('INSERT INTO lead_runs (campaign_id, workspace_id, project_id, status) VALUES (1,?,?,?)', [WS, P, 'done']);
  await seedRecord(run.insertId, P, { name: 'Loc Parse Co', phone: '+1 859-555-0201', address: '1200 Versailles Rd, Lexington, KY 40504', key: 'phone:8595550201' });
  const out = await pushRunToCrm({ workspaceId: WS, projectId: P }, run.insertId);
  assert.equal(out.created, 1);
  const contact = await one("SELECT * FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND name = 'Loc Parse Co'", [WS, P]);
  assert.equal(contact.city, 'Lexington');
  assert.equal(contact.state, 'KY');
});

test('push-crm: an unparseable address leaves city/state empty — never guessed', async () => {
  const run = await q('INSERT INTO lead_runs (campaign_id, workspace_id, project_id, status) VALUES (1,?,?,?)', [WS, P, 'done']);
  await seedRecord(run.insertId, P, { name: 'Loc Vague Co', phone: '+1 859-555-0202', address: 'Out in Kentucky somewhere', key: 'phone:8595550202' });
  const out = await pushRunToCrm({ workspaceId: WS, projectId: P }, run.insertId);
  assert.equal(out.created, 1);
  const contact = await one("SELECT * FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND name = 'Loc Vague Co'", [WS, P]);
  assert.equal(contact.city, '');
  assert.equal(contact.state, '');
});

test('push-crm dedupe path: fills only the empty fields of the existing contact, never overwrites', async () => {
  const empty = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, source) VALUES (?,?,?,?,?)', [WS, P, 'Dedupe Empty Loc', '8595550203', 'manual']);
  const filled = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, source, city, state) VALUES (?,?,?,?,?,?,?)', [WS, P, 'Dedupe Filled Loc', '8595550204', 'manual', 'Existingtown', 'TN']);
  const run = await q('INSERT INTO lead_runs (campaign_id, workspace_id, project_id, status) VALUES (1,?,?,?)', [WS, P, 'done']);
  await seedRecord(run.insertId, P, { name: 'Dedupe Empty Loc', phone: '+1 859-555-0203', address: '10 Main St, Richmond, KY 40475', key: 'phone:8595550203' });
  await seedRecord(run.insertId, P, { name: 'Dedupe Filled Loc', phone: '+1 859-555-0204', address: '20 Main St, Lexington, KY 40504', key: 'phone:8595550204' });
  const out = await pushRunToCrm({ workspaceId: WS, projectId: P }, run.insertId);
  assert.equal(out.created, 0);
  assert.equal(out.skipped, 2);
  const a = await one('SELECT * FROM crm_contacts WHERE id = ?', [empty.insertId]);
  assert.equal(a.city, 'Richmond', 'empty city filled from the record address');
  assert.equal(a.state, 'KY', 'empty state filled from the record address');
  const b = await one('SELECT * FROM crm_contacts WHERE id = ?', [filled.insertId]);
  assert.equal(b.city, 'Existingtown', 'an existing city is never overwritten');
  assert.equal(b.state, 'TN', 'an existing state is never overwritten');
});

async function seedBackfillContact({ name, phone, city = '', state = '', address, tagged = true }) {
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, source, city, state) VALUES (?,?,?,?,?,?,?)',
    [WS, P3, name, phone, tagged ? 'lead-builder' : 'manual', city, state]);
  if (tagged) await q('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [WS, c.insertId, 'lead-builder']);
  const run = await q('INSERT INTO lead_runs (campaign_id, workspace_id, project_id, status) VALUES (1,?,?,?)', [WS, P3, 'done']);
  const recId = await seedRecord(run.insertId, P3, { name, phone, address, key: `phone:${phone.replace(/\D/g, '')}` });
  await q('UPDATE lead_records SET crm_contact_id = ? WHERE id = ?', [c.insertId, recId]);
  return c.insertId;
}

test('backfill-contact-locations: fills parseable, skips the rest, second run changes 0', async () => {
  const cFill = await seedBackfillContact({ name: 'BF Fill', phone: '8595550301', address: '100 Main St, Richmond, KY 40475' });
  const cBad = await seedBackfillContact({ name: 'BF Unparseable', phone: '8595550302', address: 'No city in this string' });
  const cDone = await seedBackfillContact({ name: 'BF Done', phone: '8595550303', city: 'Kept City', state: 'OH', address: '300 Main St, Lexington, KY 40504' });
  const cPartial = await seedBackfillContact({ name: 'BF Partial', phone: '8595550304', city: 'Preset City', address: '200 Elm St, Berea, KY 40403' });
  const cUntagged = await seedBackfillContact({ name: 'BF Untagged', phone: '8595550305', address: '400 Main St, Lexington, KY 40504', tagged: false });

  const view = await handler(ctx3({ run: true, action: 'backfill-contact-locations', params: {} }));
  assert.equal(view.state, 'ok');
  assert.equal(view.counts.scanned, 4, 'only tagged lead-builder contacts with a linked record are walked');
  assert.equal(view.counts.filled, 2, 'BF Fill (both fields) + BF Partial (state only)');
  assert.equal(view.counts.alreadyFilled, 1, 'BF Done was already complete');
  assert.equal(view.counts.unparseable.length, 1);
  assert.equal(Number(view.counts.unparseable[0].contact_id), Number(cBad));
  assert.equal(view.counts.unparseable[0].address, 'No city in this string');

  const fill = await one('SELECT * FROM crm_contacts WHERE id = ?', [cFill]);
  assert.equal(fill.city, 'Richmond'); assert.equal(fill.state, 'KY');
  const partial = await one('SELECT * FROM crm_contacts WHERE id = ?', [cPartial]);
  assert.equal(partial.city, 'Preset City', 'existing city kept');
  assert.equal(partial.state, 'KY', 'only the empty field was filled');
  const done = await one('SELECT * FROM crm_contacts WHERE id = ?', [cDone]);
  assert.equal(done.city, 'Kept City'); assert.equal(done.state, 'OH');
  const untagged = await one('SELECT * FROM crm_contacts WHERE id = ?', [cUntagged]);
  assert.equal(untagged.city, '', 'untagged contacts are out of scope');

  const again = await backfillContactLocations({ workspaceId: WS, projectId: P3 });
  assert.equal(again.filled, 0, 'idempotent: a second run changes nothing');
  assert.equal(again.alreadyFilled, 3);
  assert.equal(again.unparseable.length, 1, 'the unparseable row is reported again, still untouched');
});

test('backfill preview without run=true writes nothing', async () => {
  const c = await seedBackfillContact({ name: 'BF Preview', phone: '8595550306', address: '500 Main St, Lexington, KY 40504' });
  const view = await handler(ctx3({ action: 'backfill-contact-locations', params: {} }));
  assert.match(view.message, /would be filled/);
  const row = await one('SELECT * FROM crm_contacts WHERE id = ?', [c]);
  assert.equal(row.city, '', 'the preview wrote nothing');
});
