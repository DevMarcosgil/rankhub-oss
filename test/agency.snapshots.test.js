// test/agency.snapshots.test.js - snapshots (migration 304): configuration only, additive loads, id remapping, secret
// blanking, per-member permissions, share links, push updates, and isolation between agencies. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub, seedConfig } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const snaps = await import('../src/agency/snapshots.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

async function setup() {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const seeded = await seedConfig(a.workspaceId, a.projectId);
  const sub = await newSub(a, 'Acme Roofing');
  const snap = (await a.post('/agency/snapshots', { name: 'Roofer starter', description: 'Pipeline, forms, calendar', project_id: a.projectId })).json();
  return { a, seeded, sub, snap };
}

test('a snapshot holds setup only: no contact, price, secret or token travels', async () => {
  const { a, seeded, snap } = await setup();
  assert.ok(snap.id, JSON.stringify(snap));
  const row = await one('SELECT payload, sections, counts FROM agency_snapshots WHERE id = ?', [snap.id]);
  for (const marker of [...seeded.customer, ...seeded.secrets, 'a'.repeat(32), 'b'.repeat(64), 'c'.repeat(64)]) assert.ok(!row.payload.includes(marker), `${marker} must not be in the payload`);
  const payload = JSON.parse(row.payload);
  assert.equal(payload.format, 'rankhub-snapshot');
  // social (Batch S) and ads (Batch T) travel as setup sections. This fixture has neither, so the
  // payload carries the empty tables only: no posts, no account tokens, no platform ids.
  assert.deepEqual(Object.keys(payload.sections).sort(), ['ads', 'calendars', 'fields', 'forms', 'pipelines', 'social', 'templates', 'workflows']);
  assert.deepEqual(payload.sections.social, { social_queues: [], social_recurrences: [], social_post_templates: [], social_hashtag_groups: [] });
  assert.deepEqual(payload.sections.ads, { ad_campaigns: [] });
  assert.equal(row.sections, 'pipelines,fields,templates,calendars,forms,workflows,social,ads');
  assert.equal(payload.sections.pipelines[0].name, 'Roof leads');
  assert.deepEqual(payload.sections.pipelines[0].stages.map((s) => s.name), ['New lead', 'Job won']);
  assert.equal(payload.sections.fields.crm_custom_values[0].value_text, '', 'a custom value keeps its label, not its value');
  assert.equal(payload.sections.forms[0]._stage, 'Roof leads/New lead');
  const def = payload.sections.workflows[0].definition;
  assert.equal(def.trigger.config.stage_id, '@stage:Roof leads/Job won');
  assert.equal(def.steps[1].config.assignee_id, null);
  assert.equal(def.steps[0].config.url, '', 'a URL carrying a token is blanked');
  assert.ok(snap.redacted >= 2 && snap.dropped_refs >= 1, JSON.stringify(snap));
  const counts = JSON.parse(row.counts);
  assert.equal(counts.crm_calendars, 1);
  void a;
});

test('loading creates fresh copies with new tokens, remapped ids and workflows as drafts; loading again adds nothing', async () => {
  const { a, seeded, sub, snap } = await setup();
  const first = await a.post(`/agency/snapshots/${snap.id}/load`, { target_workspace_id: sub.id, project_id: sub.project_id });
  assert.equal(first.statusCode, 200, first.body);
  const W = sub.id; const P = sub.project_id;
  const pipe = await one('SELECT id FROM crm_pipelines WHERE workspace_id = ? AND project_id = ?', [W, P]);
  assert.ok(pipe);
  assert.notEqual(Number(pipe.id), seeded.pipelineId);
  const stages = await q('SELECT id, name, position, kind FROM crm_stages WHERE workspace_id = ? AND pipeline_id = ? ORDER BY position', [W, pipe.id]);
  assert.deepEqual(stages.map((s) => [s.name, s.kind]), [['New lead', 'open'], ['Job won', 'won']]);
  const form = await one('SELECT token, stage_id FROM crm_forms WHERE workspace_id = ? AND project_id = ?', [W, P]);
  assert.notEqual(form.token, 'c'.repeat(64), 'a copied form gets its own public token');
  assert.match(form.token, /^[a-f0-9]{64}$/);
  assert.equal(Number(form.stage_id), Number(stages[0].id), 'the form points at the NEW stage');
  const cal = await one('SELECT token, booking_secret FROM crm_calendars WHERE workspace_id = ? AND project_id = ?', [W, P]);
  assert.notEqual(cal.token, 'a'.repeat(32));
  assert.notEqual(cal.booking_secret, 'b'.repeat(64));
  const wf = await one('SELECT status, draft_definition, published_version_id FROM crm_workflows WHERE workspace_id = ? AND project_id = ?', [W, P]);
  assert.equal(wf.status, 'draft', 'a loaded workflow never goes live by itself');
  assert.equal(wf.published_version_id, null);
  const def = JSON.parse(wf.draft_definition);
  assert.equal(Number(def.trigger.config.pipeline_id), Number(pipe.id));
  assert.equal(Number(def.trigger.config.stage_id), Number(stages[1].id));
  assert.equal(Number(def.steps[1].config.form_id), Number((await one('SELECT id FROM crm_forms WHERE workspace_id = ?', [W])).id));
  assert.equal(def.steps[1].config.assignee_id, null);
  assert.ok(!wf.draft_definition.includes('WEBHOOK-SECRET'));
  assert.equal((await one("SELECT value_text FROM crm_custom_values WHERE workspace_id = ? AND value_key = 'office_phone'", [W])).value_text, '');
  // No customer rows were created in the target.
  for (const t of ['crm_contacts', 'crm_products']) assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${t} WHERE workspace_id = ?`, [W])).n), 0, t);
  // The source is untouched.
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_forms WHERE workspace_id = ?', [a.workspaceId])).n), 1);
  // Again: everything exists, so nothing is added and nothing is overwritten.
  await q("UPDATE crm_message_templates SET body = 'Edited by the client' WHERE workspace_id = ?", [W]);
  const second = await a.post(`/agency/snapshots/${snap.id}/load`, { target_workspace_id: sub.id, project_id: sub.project_id });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.json().created, {});
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pipelines WHERE workspace_id = ?', [W])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflows WHERE workspace_id = ?', [W])).n), 1);
  assert.equal((await one('SELECT body FROM crm_message_templates WHERE workspace_id = ?', [W])).body, 'Edited by the client');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM agency_snapshot_loads WHERE snapshot_id = ?', [snap.id])).n), 2);
});

test('loading into an account that already has the pipeline adds the missing stage only; a chosen section is the only one loaded', async () => {
  const { a, sub, snap } = await setup();
  const pipe = await q("INSERT INTO crm_pipelines (workspace_id, project_id, name, is_default) VALUES (?,?,?,1)", [sub.id, sub.project_id, 'Roof leads']);
  await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,'New lead',0,'open')", [sub.id, pipe.insertId]);
  assert.equal((await a.post(`/agency/snapshots/${snap.id}/load`, { target_workspace_id: sub.id, project_id: sub.project_id, sections: ['pipelines'] })).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pipelines WHERE workspace_id = ?', [sub.id])).n), 1);
  assert.deepEqual((await q('SELECT name FROM crm_stages WHERE workspace_id = ? ORDER BY position, id', [sub.id])).map((r) => r.name), ['New lead', 'Job won']);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_forms WHERE workspace_id = ?', [sub.id])).n), 0, 'only the pipelines section was loaded');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflows WHERE workspace_id = ?', [sub.id])).n), 0);
  // A form without its stage section is skipped with a warning, not attached to a wrong stage.
  const other = await newSub(a, 'Other Roofing');
  const res = await a.post(`/agency/snapshots/${snap.id}/load`, { target_workspace_id: other.id, project_id: other.project_id, sections: ['forms'] });
  assert.equal(res.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_forms WHERE workspace_id = ?', [other.id])).n), 0);
  assert.equal(res.json().warnings.length, 1);
});

test('a load target must be the agency or one of its accounts, and the project must belong to it', async () => {
  const { a, snap, sub } = await setup();
  const stranger = await tenant(app, 'stranger@example.com', { plan: 'pro' });
  for (const target of [{ target_workspace_id: stranger.workspaceId, project_id: stranger.projectId }, { target_workspace_id: sub.id, project_id: stranger.projectId }, { target_workspace_id: sub.id, project_id: 999999 }]) {
    const res = await a.post(`/agency/snapshots/${snap.id}/load`, target);
    assert.equal(res.statusCode, 404, JSON.stringify(target));
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pipelines WHERE workspace_id = ?', [stranger.workspaceId])).n), 0);
  // And a snapshot can only be made from the agency's own project or an account's.
  assert.equal((await a.post('/agency/snapshots', { name: 'Steal', project_id: stranger.projectId })).statusCode, 404);
  assert.equal((await a.post('/agency/snapshots', { name: 'Steal', source_workspace_id: stranger.workspaceId, project_id: stranger.projectId })).statusCode, 404);
  assert.equal(await one("SELECT id FROM agency_snapshots WHERE name = 'Steal'"), null);
});

test('permissions: a team member can create, share or load snapshots only when the owner ticked it', async () => {
  const { a, snap, sub } = await setup();
  const staff = await addUser(app, a.workspaceId, 'staff@example.com', 'admin');
  assert.equal((await staff.post('/agency/snapshots', { name: 'Nope', project_id: a.projectId })).statusCode, 403);
  assert.equal((await staff.post(`/agency/snapshots/${snap.id}/load`, { target_workspace_id: sub.id, project_id: sub.project_id })).statusCode, 403);
  assert.equal((await staff.post(`/agency/snapshots/${snap.id}/links`, {})).statusCode, 403);
  assert.equal((await staff.post('/agency/snapshot-perms', { user_id: staff.userId, can_load: '1', can_create: '1', can_share: '1' })).statusCode, 403, 'the member cannot grant themselves');
  assert.equal((await a.post('/agency/snapshot-perms', { user_id: staff.userId, can_load: '1' })).statusCode, 200);
  assert.equal((await staff.post(`/agency/snapshots/${snap.id}/load`, { target_workspace_id: sub.id, project_id: sub.project_id })).statusCode, 200);
  assert.equal((await staff.post('/agency/snapshots', { name: 'Still no', project_id: a.projectId })).statusCode, 403, 'load does not imply create');
  assert.equal((await staff.post(`/agency/snapshots/${snap.id}/links`, {})).statusCode, 403, 'load does not imply share');
  const stranger = await tenant(app, 'stranger@example.com', { plan: 'pro' });
  assert.equal((await a.post('/agency/snapshot-perms', { user_id: stranger.userId, can_load: '1' })).statusCode, 404, 'only the agency team can be given a flag');
});

test('share links: hashed, scoped to a section list, limited uses, expiry, revocation; the person loading uses their own project', async () => {
  const { a, snap } = await setup();
  const made = (await a.post(`/agency/snapshots/${snap.id}/links`, { sections: ['pipelines', 'fields'], max_uses: 1, expires_days: 3 })).json();
  assert.match(made.token, new RegExp(`^rhs_${a.workspaceId}\\.[A-Za-z0-9_-]{43}$`));
  assert.deepEqual(made.sections, ['pipelines', 'fields']);
  const stored = await one('SELECT token_hash FROM agency_snapshot_links WHERE snapshot_id = ?', [snap.id]);
  assert.notEqual(stored.token_hash, made.token);
  const url = `/share/snapshot/${made.token}`;

  // The public preview shows the name and what is inside; never the payload.
  const preview = await app.inject({ method: 'GET', url, headers: { accept: 'application/json' } });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().name, 'Roofer starter');
  assert.equal(preview.json().can_load, false);
  assert.ok(!preview.body.includes('payload') && !preview.body.includes('Roof leads'));
  assert.equal((await app.inject({ method: 'GET', url: `/share/snapshot/rhs_${a.workspaceId}.${'A'.repeat(43)}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/share/snapshot/rhs_${a.workspaceId + 1}.${made.token.split('.')[1]}` })).statusCode, 404, 'the right secret under another agency id is nothing');

  const taker = await tenant(app, 'taker@example.com', { plan: 'pro' });
  const member = await addUser(app, taker.workspaceId, 'viewer@example.com', 'member');
  const anon = await app.inject({ method: 'POST', url: `${url}/load`, payload: { project_id: taker.projectId }, headers: { accept: 'application/json' } });
  assert.ok([401, 403].includes(anon.statusCode), `no session -> ${anon.statusCode}`);
  assert.equal((await member.post(`${url}/load`, { project_id: taker.projectId })).statusCode, 403, 'a plain member cannot load a setup');
  assert.equal((await taker.post(`${url}/load`, { project_id: a.projectId })).statusCode, 404, 'not into someone else\'s project');
  assert.equal(Number((await one('SELECT uses FROM agency_snapshot_links WHERE snapshot_id = ?', [snap.id])).uses), 0, 'a refused load does not use up the link');
  const done = await taker.post(`${url}/load`, { project_id: taker.projectId });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pipelines WHERE workspace_id = ?', [taker.workspaceId])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_forms WHERE workspace_id = ?', [taker.workspaceId])).n), 0, 'only the link\'s sections');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflows WHERE workspace_id = ?', [taker.workspaceId])).n), 0);
  assert.equal((await taker.post(`${url}/load`, { project_id: taker.projectId })).statusCode, 404, 'one use only');
  assert.equal((await one("SELECT via FROM agency_snapshot_loads WHERE target_workspace_id = ?", [taker.workspaceId])).via, 'link');

  // Expiry and revocation.
  const two = (await a.post(`/agency/snapshots/${snap.id}/links`, { max_uses: 0, expires_days: 1 })).json();
  await q('UPDATE agency_snapshot_links SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE token_hash = ?', [(await import('../src/agency/util.js')).sha256(two.token)]);
  assert.equal((await taker.post(`/share/snapshot/${two.token}/load`, { project_id: taker.projectId })).statusCode, 404);
  const three = (await a.post(`/agency/snapshots/${snap.id}/links`, { max_uses: 0 })).json();
  assert.equal((await taker.post(`/share/snapshot/${three.token}/load`, { project_id: taker.projectId })).statusCode, 200);
  const linkId = (await one('SELECT id FROM agency_snapshot_links WHERE token_hash = ?', [(await import('../src/agency/util.js')).sha256(three.token)])).id;
  assert.equal((await a.post(`/agency/snapshot-links/${linkId}/revoke`)).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: `/share/snapshot/${three.token}` })).statusCode, 404);
  // Another agency cannot revoke it either way.
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  assert.equal((await b.post(`/agency/snapshot-links/${linkId}/revoke`)).json().ok, false);
});

test('push update: a refreshed snapshot adds only what is new, only to accounts that loaded it and still belong to the agency', async () => {
  const { a, seeded, snap, sub } = await setup();
  const sub2 = await newSub(a, 'Second Roofing');
  const ejected = await newSub(a, 'Leaving Roofing');
  for (const s of [sub, ejected]) assert.equal((await a.post(`/agency/snapshots/${snap.id}/load`, { target_workspace_id: s.id, project_id: s.project_id })).statusCode, 200);
  assert.equal((await a.post(`/agency/sub-accounts/${ejected.id}/eject`)).statusCode, 200);
  // The source gains a template; the snapshot is re-read as version 2.
  await q("INSERT INTO crm_message_templates (workspace_id, project_id, name, channel, body) VALUES (?,?,'Follow up','sms','Checking in.')", [a.workspaceId, a.projectId]);
  const refreshed = (await a.post(`/agency/snapshots/${snap.id}/refresh`)).json();
  assert.equal(refreshed.version, 2);
  await q("UPDATE crm_message_templates SET body = 'Client wording' WHERE workspace_id = ? AND name = 'Thanks'", [sub.id]);
  const pushed = (await a.post(`/agency/snapshots/${snap.id}/push`)).json();
  assert.equal(pushed.targets.length, 1, 'only the account still under the agency');
  assert.equal(pushed.targets[0].workspace_id, sub.id);
  assert.deepEqual((await q("SELECT name FROM crm_message_templates WHERE workspace_id = ? ORDER BY name", [sub.id])).map((r) => r.name), ['Follow up', 'Thanks']);
  assert.equal((await one("SELECT body FROM crm_message_templates WHERE workspace_id = ? AND name = 'Thanks'", [sub.id])).body, 'Client wording', 'what the client changed is kept');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_message_templates WHERE workspace_id = ?', [ejected.id])).n), 1, 'the ejected account got nothing');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_message_templates WHERE workspace_id = ?', [sub2.id])).n), 0, 'an account that never loaded it got nothing');
  void seeded;
});

test('another agency cannot read, refresh, push, share or delete a snapshot', async () => {
  const { a, snap } = await setup();
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  for (const [url, payload] of [[`/agency/snapshots/${snap.id}/refresh`, {}], [`/agency/snapshots/${snap.id}/push`, {}], [`/agency/snapshots/${snap.id}/links`, {}], [`/agency/snapshots/${snap.id}/delete`, {}]]) {
    assert.equal((await b.post(url, payload)).statusCode, 404, url);
  }
  assert.ok(await one('SELECT id FROM agency_snapshots WHERE id = ?', [snap.id]));
  const listB = (await b.get('/agency?tab=snapshots')).json();
  assert.equal(listB.snapshots.length, 0);
  assert.ok(!JSON.stringify(listB).includes('Roofer starter'));
  assert.equal((await a.post(`/agency/snapshots/${snap.id}/delete`)).statusCode, 200);
  assert.equal(await one('SELECT id FROM agency_snapshots WHERE id = ?', [snap.id]), null);
});

test('buildPayload only ever reads the allow-listed tables', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/agency/snapshots.js', import.meta.url), 'utf8');
  const tables = [...new Set([...src.matchAll(/\b(crm_[a-z_]+)\b/g)].map((m) => m[1]))].sort();
  const forbidden = tables.filter((t) => /contact|conversation|message_log|messages$|document|payment|invoice|price|product|note|review|appointment|estimate_templates|activity|consent|submission|call_logs|coupon|gift/.test(t) && !['crm_message_templates', 'crm_contact_statuses'].includes(t));
  assert.deepEqual(forbidden, [], `snapshots.js must not mention customer-data tables: ${forbidden}`);
  void snaps;
});
