import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const root = '/ros/grow/licenses';
let app, owner, other, second;
const project = async (t, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
  [t.workspaceId, name, name + '.example'])).insertId;
async function tenant(name) {
  const t = await createWorkspaceWithOwner({ workspaceName: name, email: name + '@example.com', password: 'only-a-test-12345' });
  const cookie = 'rh_session=' + signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { ...t, browser: createBrowser(app, { cookie }), cookie, project: await project(t, name) };
}
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({ logger: false });
  owner = await tenant('license-start');
  other = await tenant('license-other');
  second = await project(owner, 'license-second');
});
after(async () => { await app?.close(); await closePool(); });
const get = async (t, p = t.project) => (await t.browser.get(root + '?format=json&project=' + p)).json();
const save = (t, body) => t.browser.post(root, { project: t.project, ...body });
const sample = { action: 'add', state: 'KY', title: 'Local permit', authority: 'Example City', level: 'local',
  status: 'active', expires: '2024-03-10', days: '30', evidence: 'Folder 4', notes: 'Original renewal' };

test('free workspace owner finds the center in Grow and can open all 50 states plus DC', async () => {
  const grow = await owner.browser.get('/ros/grow?project=' + owner.project);
  assert.match(grow.body, /\/ros\/grow\/licenses\?project=/);
  const page = await owner.browser.get(root + '?state=KY&project=' + owner.project);
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /Kentucky/);
  assert.match(page.body, /name="_csrf"/);
  const { states, items } = await get(owner);
  assert.equal(items.length, 0);
  assert.equal(new Set(states.map(s => s.code)).size, 51);
  assert.ok(states.every(s => s.agency && s.url.startsWith('https://') && s.portal.startsWith('https://')));
  assert.ok(states.some(s => s.code === 'DC'));
});

test('an explicit project, valid CSRF, direct owner session and exact tenant scope are required', async () => {
  assert.equal((await owner.browser.get(root + '?project=' + other.project)).statusCode, 404);
  assert.equal((await save(owner, { ...sample, project: other.project })).statusCode, 404);
  assert.equal((await owner.browser.post(root + '?project=' + second, { project: owner.project, ...sample })).statusCode, 404);
  assert.equal((await app.inject({ method:'POST', url:root, headers:{ cookie:owner.cookie }, payload:{ ...sample, project:owner.project } })).statusCode, 403);
  await q("UPDATE users SET role='admin' WHERE id=?", [other.userId]);
  for (const suffix of ['', '/calendar.ics', '/register.csv']) {
    assert.equal((await other.browser.get(root + suffix + '?project=' + other.project)).statusCode, 403);
  }
  assert.equal((await save(other, sample)).statusCode, 403);
  await q("UPDATE users SET role='owner' WHERE id=?", [other.userId]);
});

test('state checklists are idempotent, jurisdiction-specific and do not claim compliance', async () => {
  const start = { action: 'start', state: 'KY', trade: 'Roofing', city: 'Example County' };
  const both = await Promise.all([save(owner, start), save(owner, start)]);
  assert.deepEqual(both.map(r => r.statusCode), [303, 303]);
  const first = (await get(owner)).items;
  assert.ok(first.length >= 5);
  assert.ok(first.every(r => r.status === 'research' && r.state === 'KY'));
  assert.ok(first.some(r => r.level === 'federal'));
  assert.ok(first.some(r => r.level === 'local' && r.authority.includes('Example County')));
  assert.equal(new Set(first.map(r => r.title)).size, first.length);
  assert.equal((await save(owner, { ...start, state: 'OH' })).statusCode, 303);
  assert.ok((await get(owner)).items.some(r => r.state === 'OH'));
  assert.equal((await get(owner, second)).items.length, 0);
  assert.equal((await get(other)).items.length, 0);
});

test('strict statuses, dates and evidence with safe rendering, owner reminders, calendar alarms and CSV hygiene', async () => {
  for (const bad of [{ state: 'XX' }, { state: ['KY'] }, { status: 'fake' }, { days: '366' }, { expires:'2026-02-29' },
    { title:'A\rB' }, { status:'active', evidence:'' }, { level:'bogus' }, { action:'unknown' }]) {
    assert.equal((await save(owner, { ...sample, ...bad })).statusCode, 400, JSON.stringify(bad));
  }
  const title = '=1+1, Test';
  const create = await save(owner, { ...sample, title, notes:'<script>bad()</script>' });
  assert.equal(create.statusCode, 303);
  const page = await owner.browser.get(create.headers.location);
  assert.doesNotMatch(page.body, /<script>bad\(\)<\/script>/);
  assert.match(page.body, /&lt;script&gt;/);
  const model = await get(owner);
  const row = model.items.find(r => r.title === title);
  assert.equal(row.alert, 'expired');
  assert.equal(row.remindOn, '2024-02-09');
  assert.ok(model.summary.attention >= 1);
  assert.match((await owner.browser.get('/ros/grow?project=' + owner.project)).body, /1 due or overdue/);
  const calendar = await owner.browser.get(root + '/calendar.ics?project=' + owner.project);
  assert.match(calendar.headers['content-type'], /text\/calendar/);
  assert.match(calendar.body, /DTSTART;VALUE=DATE:20240310/);
  assert.match(calendar.body, /TRIGGER:-P30D/);
  assert.doesNotMatch(calendar.body, /Folder 4|bad\(\)/);
  const csv = await owner.browser.get(root + '/register.csv?project=' + owner.project);
  assert.match(csv.body, /"'=1\+1, Test"/);
  assert.doesNotMatch(csv.body, /Folder 4|bad\(\)/);
});

test('renewal preserves history, serializes concurrent edits and supports reversible archive', async () => {
  const row = (await get(owner)).items.find(r => r.expires);
  const change = { action: 'renew', id: row.id, revision: row.revision, expires: '2099-05-01', evidence: 'Renewal certificate' };
  assert.equal((await save(owner, { ...change, expires:'2024-03-09' })).statusCode, 400);
  assert.equal((await save(other, change)).statusCode, 404);
  assert.equal((await save(owner, { ...change, project: second })).statusCode, 404);
  const both = await Promise.all([save(owner, change), save(owner, change)]);
  assert.deepEqual(both.map(r => r.statusCode).sort(), [303, 409]);
  const data = await get(owner);
  const renewed = data.items.find(r => r.id === row.id);
  assert.equal(renewed.expires, change.expires);
  assert.ok(data.history.some(r => r.action === 'renew' && r.old_expires === '2024-03-10'));
  assert.equal((await save(owner, { ...sample, id: row.id, revision: renewed.revision, action: 'edit', status: 'pending', expires:'2099-05-01' })).statusCode, 303);
  const updated = (await get(owner)).items.find(r => r.id === row.id);
  assert.equal(updated.status, 'pending');
  assert.equal((await save(owner, { action:'archive', id: row.id, revision: updated.revision })).statusCode, 303);
  const archived = (await get(owner)).items.find(r => r.id === row.id);
  assert.ok(archived.archived);
  assert.doesNotMatch((await owner.browser.get(root + '/calendar.ics?project=' + owner.project)).body, /20990501/);
  assert.equal((await save(owner, { action:'restore', id: row.id, revision: archived.revision })).statusCode, 303);
  assert.equal((await get(owner)).items.find(r => r.id === row.id).archived, false);
});

test('ROS disabled leaves no license endpoints', async () => {
  config.rosFullSuite.enabled = false;
  const disabled = await buildApp({ logger:false });
  try {
    const b = createBrowser(disabled, { cookie:owner.cookie });
    assert.equal((await b.get(root + '?project=' + owner.project)).statusCode,404);
    assert.equal((await b.post(root, { project:owner.project, ...sample })).statusCode,404);
  } finally { await disabled.close(); config.rosFullSuite.enabled = true; }
});
