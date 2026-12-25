// r11 money track (2026-10-05): BUG-048 (opening Report Builder or My Dashboard writes nothing; presets come from the
// explicit "Add preset reports" POST) and BUG-054 (a location no job uses can be deleted; one in use says why).
// Every name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const reports = await import('../src/field/reports.js');
const settings = await import('../src/field/settings.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS misc' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'misc.example']);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, b };
}
const count = async (t) => Number((await one('SELECT COUNT(*) AS n FROM field_reports WHERE workspace_id=?', [t.workspaceId])).n);

test('BUG-048: GET Report Builder and My Dashboard write no preset reports; the explicit POST adds them once', async () => {
  const t = await tenant();
  for (const path of ['report-builder', 'dashboard-mine']) {
    const r = await t.b.get(`/field/${path}?project=${t.projectId}`);
    assert.equal(r.statusCode, 200, r.body);
    const j = await t.b.get(`/field/${path}?format=json&project=${t.projectId}`);
    assert.equal(j.statusCode, 200, j.body);
  }
  assert.equal(await count(t), 0, 'opening the pages wrote nothing');
  const page = await t.b.get(`/field/report-builder?project=${t.projectId}`);
  assert.match(page.body, /name="action" value="seed-presets"/, 'the page offers the explicit action');
  assert.match(page.body, new RegExp(`Add preset reports \\(${reports.PRESETS.length}\\)`));
  const dash = await t.b.get(`/field/dashboard-mine?project=${t.projectId}`);
  assert.match(dash.body, /No saved reports yet/);

  const add = await t.b.post(`/field/report-builder?format=json&project=${t.projectId}`, { action: 'seed-presets' });
  assert.equal(add.statusCode, 200, add.body);
  assert.equal(add.json().result.added, reports.PRESETS.length);
  assert.equal(await count(t), reports.PRESETS.length);
  const again = await t.b.post(`/field/report-builder?format=json&project=${t.projectId}`, { action: 'seed-presets' });
  assert.equal(again.json().result.added, 0, 'never doubled');
  const after = await t.b.get(`/field/report-builder?project=${t.projectId}`);
  assert.doesNotMatch(after.body, /name="action" value="seed-presets"/, 'nothing left to add');
});

test('BUG-054: a location with no job can be deleted; one in use (archived jobs count) answers 409 with the reason; admin only', async () => {
  const t = await tenant();
  const used = await settings.saveLocation(t.workspaceId, { name: 'Richmond office', timezone: 'America/New_York' });
  const spare = await settings.saveLocation(t.workspaceId, { name: 'Spare office', timezone: 'America/New_York' });
  const job = await field.createJobTx(t.scope, { customer_name: 'Ivy Ivory' });
  await q('UPDATE field_jobs SET location_id=?, archived_at=NOW() WHERE id=?', [used.id, job.id]);
  const url = `/field/settings?format=json&project=${t.projectId}&tab=locations`;

  const refused = await t.b.post(url, { action: 'delete-location', location_id: String(used.id) });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /Richmond office is on 1 job .*set this location to inactive/);
  const page = await t.b.get(`/field/settings?project=${t.projectId}&tab=locations`);
  assert.match(page.body, /name="action" value="delete-location"/);

  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'm@example.com', hashPassword('longenough123'), 'Mo', 'member']);
  const m = createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
  const notAdmin = await m.post(url, { action: 'delete-location', location_id: String(spare.id) });
  assert.equal(notAdmin.statusCode, 403);

  const gone = await t.b.post(url, { action: 'delete-location', location_id: String(spare.id) });
  assert.equal(gone.statusCode, 200, gone.body);
  assert.ok(!(await one('SELECT id FROM workspace_locations WHERE id=?', [spare.id])), 'the row is gone');
  await q('UPDATE field_jobs SET location_id=NULL WHERE id=?', [job.id]);
  const now = await t.b.post(url, { action: 'delete-location', location_id: String(used.id) });
  assert.equal(now.statusCode, 200, now.body);
  const missing = await t.b.post(url, { action: 'delete-location', location_id: String(used.id) });
  assert.equal(missing.statusCode, 404);
});
