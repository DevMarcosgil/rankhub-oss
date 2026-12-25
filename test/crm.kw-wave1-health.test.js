// test/crm.kw-wave1-health.test.js — KW Wave 1 F1: database health.
// A per-contact completeness score from one pure rules module, a project
// roll-up, a cached score the nightly job refreshes, a Health column and
// filter on the contacts list, and the crm/contacts `health` action.
// Fixture math is exact: the expected percentages below are computed by
// hand from the fixture rows, not copied from the implementation.
// Needs MariaDB: TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const rules = await import('../src/crm/health-rules.js');
const health = await import('../src/crm/health.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS kw1 health') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `kw1h${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `kw1h-${seq}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const t = { b, userId, workspaceId, projectId, scope };
  t.url = (path = 'contacts', extra = '') => `/crm/${path}?format=json&project=${projectId}${extra}`;
  t.get = async (path, extra) => { const r = await b.get(t.url(path, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  t.act = (path, body, extra) => b.post(t.url(path, extra), body);
  t.must = async (path, body, extra) => { const r = await t.act(path, body, extra); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  t.page = async (extra = '') => { const r = await b.get(`/crm/contacts?project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.body; };
  return t;
}
// A contact row written straight in, so the fixture controls every field the rules read.
async function contact(t, fields) {
  const cols = { workspace_id: t.workspaceId, projectId: undefined, project_id: t.projectId, name: 'Pat', email: null, phone: '', phone_mobile: '', phone_work: '', extra_emails: null, extra_phones: null, address_line1: '', city: '', state: '', postal: '', source: 'manual', ...fields };
  delete cols.projectId;
  const keys = Object.keys(cols);
  const r = await q(`INSERT INTO crm_contacts (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, keys.map((k) => cols[k]));
  return Number(r.insertId);
}
const tag = (t, contactId, value) => q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [t.workspaceId, contactId, value]);
const openTask = (t, contactId) => q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, contactId, 'Call them back']);

// ---------- the pure rules ----------
test('rules: a complete contact scores 100 and an empty one scores only for its name', () => {
  const full = rules.scoreContact({ name: 'Pat Full', phone: '859-555-0100', email: 'pat@example.com', address_line1: '1 Main St', city: 'Lexington', state: 'KY', source: 'referral', tags: ['customer'], has_next_action: true });
  assert.equal(full.score, 100); assert.deepEqual(full.missing, []);
  const bare = rules.scoreContact({ name: 'Pat Bare' });
  assert.equal(bare.score, 10); // name only
  assert.deepEqual(bare.missing.map((m) => m.key), ['phone', 'email', 'address', 'source', 'tag', 'next_action']);
});

test('rules: a mobile or an extra phone counts as a phone; city and state together count as an address; the default source does not count', () => {
  const s = rules.scoreContact({ name: 'Pat', phone_mobile: '8595550101', extra_emails: JSON.stringify(['a@b.co']), city: 'Lexington', state: 'KY', source: 'manual' });
  assert.equal(s.present.includes('phone'), true);
  assert.equal(s.present.includes('email'), true);
  assert.equal(s.present.includes('address'), true);
  assert.equal(s.present.includes('source'), false); // 'manual' is the unrecorded default, not a source
  assert.equal(s.score, 10 + 20 + 20 + 15);
});

test('rules: the weights add to 100 and rollUp reports exact coverage', () => {
  assert.equal(rules.HEALTH_FIELDS.reduce((n, f) => n + f.weight, 0), 100);
  const scored = [rules.scoreContact({ name: 'A', phone: '8595550100' }), rules.scoreContact({ name: 'B', email: 'b@example.com' })];
  const up = rules.rollUpHealth(scored);
  assert.equal(up.contacts, 2);
  assert.equal(up.coverage.phone, 50); assert.equal(up.coverage.email, 50); assert.equal(up.coverage.address, 0);
  assert.equal(up.mean, 30); // (30 + 30) / 2 -> name 10 + one 20-point field each
});

// ---------- schema ----------
test('migration 933: health_score and health_computed_at exist on crm_contacts and start NULL', async () => {
  const cols = await q("SELECT column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_contacts' AND column_name IN ('health_score','health_computed_at')");
  assert.equal(cols.length, 2); for (const c of cols) assert.equal(c.n, 'YES');
  const t = await workspace(); const id = await contact(t, { name: 'New One' });
  const r = await one('SELECT health_score, health_computed_at FROM crm_contacts WHERE id=?', [id]);
  assert.equal(r.health_score, null); assert.equal(r.health_computed_at, null);
});

// ---------- the roll-up and the health action ----------
// Fixture: four contacts.
//   Full  — everything: 100
//   Half  — name, phone, email: 50
//   Bare  — name only: 10
//   Tasked— name + an open task (next step): 25
// Mean = (100 + 50 + 10 + 25) / 4 = 46.25 -> 46.3 (one decimal).
// Coverage: phone 2/4 = 50, email 2/4 = 50 (Full, Half), address 1/4 = 25, source 1/4 = 25, tag 1/4 = 25, next_action 2/4 = 50 (Full and Tasked both have an open task), name 4/4 = 100.
async function fixture(t) {
  const full = await contact(t, { name: 'Full Fay', phone: '859-555-0100', email: 'fay@example.com', address_line1: '1 Main St', city: 'Lexington', state: 'KY', postal: '40507', source: 'referral' });
  await tag(t, full, 'customer'); await openTask(t, full);
  const half = await contact(t, { name: 'Half Hal', phone: '859-555-0101', email: 'hal@example.com' });
  const bare = await contact(t, { name: 'Bare Bea' });
  const tasked = await contact(t, { name: 'Tasked Ted' }); await openTask(t, tasked);
  return { full, half, bare, tasked };
}

test('health action: the project roll-up matches the fixture percentages exactly', async () => {
  const t = await workspace(); await fixture(t);
  const r = await t.must('contacts', { action: 'health' });
  assert.equal(r.contacts, 4);
  assert.equal(r.mean, 46.3);
  assert.deepEqual(r.coverage, { name: 100, phone: 50, email: 50, address: 25, source: 25, tag: 25, next_action: 50 });
});

test('health action: one contact reports its score and the fields it is missing', async () => {
  const t = await workspace(); const { half } = await fixture(t);
  const r = await t.must('contacts', { action: 'health', contact_id: half });
  assert.equal(r.score, 50);
  assert.deepEqual(r.missing.map((m) => m.key), ['address', 'source', 'tag', 'next_action']);
});

test('health: another workspace or project never leaks into the roll-up', async () => {
  const t = await workspace(); await fixture(t);
  const other = await workspace(); await contact(other, { name: 'Elsewhere', phone: '859-555-9999', email: 'e@example.com' });
  const r = await t.must('contacts', { action: 'health' });
  assert.equal(r.contacts, 4);
  const theirs = await other.must('contacts', { action: 'health' });
  assert.equal(theirs.contacts, 1);
});

// ---------- the cached score, the recompute action and the nightly job ----------
test('recompute stamps every contact; the job handler recomputes a project the same way', async () => {
  const t = await workspace(); const { full, bare } = await fixture(t);
  const r = await t.must('contacts', { action: 'recompute-health' });
  assert.equal(r.queued, true);
  await tick();
  let rows = await q('SELECT id, health_score FROM crm_contacts WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
  assert.equal(rows.find((x) => Number(x.id) === full).health_score, 100);
  assert.equal(rows.find((x) => Number(x.id) === bare).health_score, 10);
  // a field changes; the cached score is stale until the job runs again
  await q("UPDATE crm_contacts SET email='bea@example.com' WHERE id=?", [bare]);
  const out = await health.recomputeProjectHealth(t.scope);
  assert.equal(out.contacts, 4);
  rows = await q('SELECT id, health_score FROM crm_contacts WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
  assert.equal(rows.find((x) => Number(x.id) === bare).health_score, 30);
});

// ---------- the list: column, sort and filter ----------
test('contacts list: health sorts and the health filter keeps only the band asked for', async () => {
  const t = await workspace(); const { full, bare, tasked } = await fixture(t);
  await health.recomputeProjectHealth(t.scope);
  const desc = await t.get('contacts', '&sort=health:desc');
  assert.equal(desc.extra.contacts[0].id, full);
  assert.equal(desc.extra.contacts[0].health_score, 100);
  const low = await t.get('contacts', '&health=low');
  assert.deepEqual(low.extra.contacts.map((c) => c.id).sort((a, b) => a - b), [bare, tasked].sort((a, b) => a - b));
  const unscored = await workspace(); await contact(unscored, { name: 'Fresh' });
  const un = await unscored.get('contacts', '&health=unscored');
  assert.equal(un.extra.contacts.length, 1);
  // the column is offered in the column picker data
  assert.ok(desc.extra.allColumns.some((c) => c.key === 'health'));
});

test('contacts page renders the cached score in the list when the Health column is on', async () => {
  const t = await workspace(); await fixture(t);
  await health.recomputeProjectHealth(t.scope);
  await t.must('contacts', { action: 'save-list-prefs', list_columns: ['health'], page_size: 25 });
  const html = await t.page('');
  assert.match(html, /100%/);
});
