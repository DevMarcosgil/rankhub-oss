import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';
await ensureTestDb();
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { q, closePool } = await import('../src/db.js');
const history = await import('../src/seo/market-history.js');
const domain = 'cedarroofing.com', url = 'https://' + domain + '/';
const makePage = (date, links = []) => ({ url, status: 'observed', observedAt: date + 'T01:23:00Z', links: links.map(path => ({ url: url + path })) });
let scope, other, sibling;
before(async () => {
  await resetTables();
  const create = async name => (await createWorkspaceWithOwner({ workspaceName: name, email: name + '@example.org', password: 'this-is-test-only' })).workspaceId;
  const project = async (workspaceId, title) => {
    const projectId = (await q('INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,?)', [workspaceId, title, title + '.example'])).insertId;
    await q('INSERT INTO competitor_watch(project_id,domain) VALUES(?,?)', [projectId, domain]);
    return { workspaceId, projectId };
  };
  scope = await project(await create('first'), 'primary');
  other = await project(await create('foreign'), 'elsewhere');
  sibling = await project(scope.workspaceId, 'sibling');
});
after(closePool);
const insert = (s, month, rows) => q('INSERT INTO market_reports(workspace_id,project_id,report_month,report_json) VALUES (?,?,?,?)',
  [s.workspaceId, s.projectId, month, JSON.stringify({ month, rows })]);

test('company evidence is read from the most recent observed watched domain inside the specific workspace and business', async () => {
  await insert(scope, '2026-01', [{ domain, page: makePage('2026-02-01', ['services/baseline']) }]);
  await insert(scope, '2026-02', [
    { domain: 'other.com', page: makePage('2026-03-01', ['services/other']) },
    { domain, page: makePage('2026-03-02', ['services/roofing']) },
  ]);
  await insert(scope, '2026-03', [{ domain, page: { status: 'restricted' } }]);
  await insert(other, '2026-04', [{ domain, page: makePage('2026-05-01', ['services/foreign']) }]);
  await insert(sibling, '2026-04', [{ domain, page: makePage('2026-05-01', ['services/sibling']) }]);
  const read = history.readCompanySiteSignals;
  const facts = await read(scope, 'WWW.CEDARROOFING.COM');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].url, url + 'services/roofing');
  assert.equal(facts[0].observedOn, '2026-03-02');
  assert.deepEqual(await read({ ...scope, workspaceId: other.workspaceId }, domain), []);
  assert.deepEqual(await read(scope, 'other.com'), []);
  assert.deepEqual(await read(null, domain), []);
  assert.deepEqual(await read(scope, 'https://cedarroofing.com/?key=secret'), []);
  await q('DELETE FROM competitor_watch WHERE project_id=?', [scope.projectId]);
  assert.deepEqual(await read(scope, domain), []);
});
