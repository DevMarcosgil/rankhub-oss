// test/crm.webinar-tabs.test.js — GHL parity D-A5-110 (flag CRM_WEBINAR_TABS): the webinar list's Live / On-demand / Recurring
// tabs and status quick filter, through the page and the JSON read. Another workspace sees none of it. Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.webinar-tabs.test.js. Names and dates are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const WB = await import('../src/sites/webinars.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `wbt${seq}@example.com`, password: 'longenough123', workspaceName: `WBT ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `wbt${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId, admin: true };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, projectId, workspaceId };
}
const seed = async (scope) => {
  await WB.saveWebinar(scope, { title: 'Live one', kind: 'live', sessions: '2030-01-01T19:00:00Z', duration_min: '60', status: 'active' });
  await WB.saveWebinar(scope, { title: 'Weekly one', kind: 'live', weekly_time: '18:00', weekly_weekday: '2', tz: 'America/New_York', duration_min: '45', status: 'draft' });
  await WB.saveWebinar(scope, { title: 'Evergreen one', kind: 'evergreen', slots: '09:00,13:00', tz: 'UTC', duration_min: '30', status: 'active' });
};
const titles = (extra) => extra.webinars.map((w) => w.title).sort();

test('flag off (the default): the list is unchanged, no tab data and no tab markup', async () => {
  assert.equal(config.crm.webinarTabs, false);
  const t = await tenant();
  await seed(t.scope);
  const r = await t.b.get(`/crm/sites?format=json&project=${t.projectId}&tab=webinars&wtab=live&wstatus=draft`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  const extra = r.json().extra;
  assert.equal(extra.webinarTabCounts, undefined);
  assert.deepEqual(titles(extra), ['Evergreen one', 'Live one', 'Weekly one'], 'the query parameters are ignored with the flag off');
  const page = await t.b.get(`/crm/sites?project=${t.projectId}&tab=webinars`);
  assert.equal(page.statusCode, 200);
  assert.equal(page.body.includes('wb-tabs'), false);
});

test('flag on: counts, tabs and quick filters narrow the list; the page shows the tabs', async () => {
  config.crm.webinarTabs = true;
  try {
    const t = await tenant();
    await seed(t.scope);
    const base = `/crm/sites?format=json&project=${t.projectId}&tab=webinars`;
    const all = (await t.b.get(base)).json().extra;
    assert.deepEqual(all.webinarTabCounts, { all: 3, live: 1, recurring: 1, on_demand: 1 });
    assert.deepEqual(titles((await t.b.get(`${base}&wtab=recurring`)).json().extra), ['Weekly one']);
    assert.deepEqual(titles((await t.b.get(`${base}&wtab=on_demand`)).json().extra), ['Evergreen one']);
    assert.deepEqual(titles((await t.b.get(`${base}&wtab=live&wstatus=active`)).json().extra), ['Live one']);
    assert.deepEqual(titles((await t.b.get(`${base}&wtab=live&wstatus=draft`)).json().extra), []);
    assert.deepEqual(titles((await t.b.get(`${base}&wtab=nonsense&wstatus=nonsense`)).json().extra), ['Evergreen one', 'Live one', 'Weekly one']);
    const page = await t.b.get(`/crm/sites?project=${t.projectId}&tab=webinars&wtab=recurring&wstatus=draft`);
    assert.equal(page.statusCode, 200, page.body.slice(0, 200));
    assert.match(page.body, /class="wb-tab on"[^>]*>Recurring/, 'the Recurring tab is on');
    assert.match(page.body, /title="1 webinar: Live"/, 'hover text carries the count');
    assert.match(page.body, /wstatus=draft/, 'quick filters link with the status');
  } finally { config.crm.webinarTabs = false; }
});

test('another workspace sees its own counts only, and an unknown tab is not a way to read another list', async () => {
  config.crm.webinarTabs = true;
  try {
    const a = await tenant();
    const b = await tenant();
    await seed(a.scope);
    const other = (await b.b.get(`/crm/sites?format=json&project=${b.projectId}&tab=webinars`)).json().extra;
    assert.deepEqual(other.webinarTabCounts, { all: 0, live: 0, recurring: 0, on_demand: 0 });
    assert.deepEqual(other.webinars, []);
    const cross = await a.b.get(`/crm/sites?format=json&project=${b.projectId}&tab=webinars`);
    assert.ok(cross.statusCode === 404 || cross.json().extra?.webinarTabCounts?.all === 0, 'a project of another workspace is not readable from this login');
  } finally { config.crm.webinarTabs = false; }
});
