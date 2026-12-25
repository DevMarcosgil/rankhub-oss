// GHL lane batch B9: the Launchpad setup guide checks real rows, moves as work is done, writes nothing when read,
// and renders the GHL-style layout (groups left, steps right, progress).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${p.insertId}${extra}`;
  return {
    workspaceId, projectId: p.insertId, b,
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    must: async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
const stepOf = (vm, key) => vm.extra.groups.flatMap(g => g.steps).find(s => s.key === key);

test('setup steps are computed from real records and progress moves as work is done; reading writes nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const before = await a.read('launchpad');
  assert.deepEqual(before.extra.groups.map(g => g.title), ['Foundational setup', 'Sales & conversations', 'Website & monetization']);
  assert.equal(stepOf(before, 'project').done, true);
  for (const k of ['contacts', 'calendar', 'form', 'workflow', 'reviews', 'product', 'business']) assert.equal(stepOf(before, k).done, false, k);
  const start = before.extra.pct;
  const activity = Number((await one('SELECT COUNT(*) n FROM crm_activity')).n);
  await a.read('launchpad');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_activity')).n), activity, 'reading the guide writes nothing');
  await a.must('contacts', { action: 'create', name: 'First' });
  await a.must('calendars', { action: 'create-calendar', name: 'Visits' });
  await a.must('payments', { action: 'save-settings', business_name: 'Acme Roofing' });
  await a.must('reputation', { action: 'save-settings', review_url: 'https://g.page/r/x/review' });
  const after = await a.read('launchpad');
  for (const k of ['contacts', 'calendar', 'business', 'reviews']) assert.equal(stepOf(after, k).done, true, k);
  assert.ok(after.extra.pct > start);
  assert.equal(after.extra.active, 'foundation', 'the first unfinished group is opened');
  // Another workspace's records never tick this project's steps.
  const b = await tenant('owner-b@example.com');
  assert.equal(stepOf(await b.read('launchpad'), 'contacts').done, false);
  const page = await a.b.get(`/crm/launchpad?project=${a.projectId}&group=sales`);
  assert.equal(page.statusCode, 200);
  for (const l of ['class="crm-head"', 'Launchpad', 'lp-progress', 'lp-groups', 'lp-steps', 'Sales &amp; conversations', 'Publish a workflow']) assert.match(page.body, new RegExp(l));
});
