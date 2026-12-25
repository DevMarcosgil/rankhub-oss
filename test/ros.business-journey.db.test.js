import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, web, owner, project, sibling, foreign, outsider;
const path = '/ros/grow/journey';
const url = (id = project) => path + '?project=' + id;
const read = async (id = project) => {
  const res = await web.get(url(id) + '&format=json');
  assert.equal(res.statusCode, 200, res.body.slice(0, 180));
  return res.json();
};
const post = input => web.post(url() + '&format=json', input);
const cookie = user => 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 });
before(async () => {
  await resetTables();
  const signup = async name => {
    const user = await createWorkspaceWithOwner({ email: name + '@example.com', password: 'a-long-test-password', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    return user;
  };
  owner = await signup('journey');
  outsider = await signup('another');
  const add = async (user, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [user.workspaceId, name, name + '.example'])).insertId;
  project = await add(owner, 'Builder');
  sibling = await add(owner, 'Shop');
  foreign = await add(outsider, 'Other');
  app = await buildApp({ logger: false });
  web = createBrowser(app, { cookie: cookie(owner) });
});
after(async () => { await app?.close(); await closePool(); });

test('both Grow entry points lead to a private per-business tracker, reading it creates no plan', async () => {
  for (const hub of ['/ros/grow', '/library/app/grow']) {
    const res = await web.get(hub + '?project=' + project);
    assert.equal(res.statusCode, 200);
    assert.ok(res.body.includes(url()), hub);
  }
  const page = await web.get(url());
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="_csrf"/);
  assert.match(page.headers['cache-control'], /no-store/);
  const view = await read();
  assert.equal(view.current, 'solo');
  assert.equal(view.stages.length, 7);
  assert.equal(view.revision, 0);
  assert.equal(await one('SELECT revision FROM business_journeys WHERE workspace_id=? AND project_id=?', [owner.workspaceId, project]), null);
  assert.equal((await web.get(url(foreign))).statusCode, 404);
  assert.equal((await web.post(url(), { project: sibling, action: 'stage', stage: 'team', revision: 0 })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: url(), headers: { cookie: cookie(owner) }, payload: {} })).statusCode, 403);
});

test('a simultaneous edit cannot overwrite evidence, stale writes fail, notes stay out of the export', async () => {
  const revision = (await read()).revision;
  const input = { revision, action: 'milestone', key: 'foundation', status: 'done', note: '<script>private-note</script>',
    assignee: owner.userId, due: '2027-01-01' };
  const results = await Promise.all([post(input), post(input)]);
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
  const view = await read();
  assert.equal(view.stages[0].done, 1);
  assert.equal(view.history.length, 1);
  assert.equal((await read(sibling)).revision, 0);
  const html = await web.get(url());
  assert.match(html.body, /&lt;script&gt;private-note/);
  assert.doesNotMatch(html.body, /<script>private-note/);
  for (const override of [{ key: '__proto__' }, { note: ' ' }, { due: '2026-02-30' }, { assignee: outsider.userId }, { status: 'approved' }]) {
    assert.equal((await post({ ...input, revision: view.revision, ...override })).statusCode, 400);
  }
  const summary = await web.get(path + '/summary.json?project=' + project);
  assert.equal(summary.statusCode, 200);
  assert.match(summary.headers['content-disposition'], /attachment/);
  assert.doesNotMatch(summary.body, /private-note|@example|assignee|userId|history/);
  assert.equal(summary.json().stages[0].done, 1);
});

test('the project snapshot excludes deleted jobs, drafts and other businesses, keeps currencies separate', async () => {
  for (const pid of [project, sibling]) {
    const base = [owner.workspaceId, pid];
    const contact = (await q('INSERT INTO crm_contacts (workspace_id,project_id,name) VALUES (?,?,?)', [...base, 'Private customer'])).insertId;
    const job = (await q("INSERT INTO field_jobs (workspace_id,project_id,job_code,contact_id) VALUES (?,?,'ONE',?)", [...base, contact])).insertId;
    await q("INSERT INTO field_jobs (workspace_id,project_id,job_code,deleted_at) VALUES (?,?,'DEL',NOW())", base);
    for (const [currency, status, paid] of [['USD','draft',0],['USD','void',0],['CAD','sent',0],['USD','paid',10000],['USD','partial',2000]]) {
      await q("INSERT INTO crm_documents (workspace_id,project_id,contact_id,field_job_id,kind,title,currency,status,total_cents,paid_cents,credited_cents) VALUES (?,?,?,?,'invoice','Bill',?,?,10000,?,?)",
        [...base, contact, job, currency, status, paid, status === 'partial' ? 500 : 0]);
    }
  }
  const { evidence } = await read();
  assert.equal(evidence.jobs, 1);
  assert.equal(evidence.customers, 1);
  assert.equal(evidence.paidJobs, 1);
  assert.equal(evidence.invoices.find(i => i.currency === 'USD').openCents, 7500);
  assert.equal(evidence.invoices.find(i => i.currency === 'CAD').openCents, 10000);
  assert.equal(evidence.invoices.find(i => i.currency === 'USD').largestShare, 100);
  const response = await web.get(path + '/summary.json?project=' + project);
  assert.doesNotMatch(response.body, /Private customer/);
});

test('hiring and deal scenarios use exact cents, SOP revisions are retained, selling requires explicit closing evidence', async () => {
  const save = async (input, code = 200) => {
    const response = await post({ revision: (await read()).revision, ...input });
    assert.equal(response.statusCode, code, response.body.slice(0, 150));
  };
  await save({ action: 'stage', stage: 'hire' });
  await save({ action: 'hire', payroll: '3600.01', overhead: '100', contribution: '100' });
  assert.equal((await read()).hire.jobsNeeded, 38);
  await save({ action: 'hire', payroll: '3.011', overhead: '20', contribution: '0' }, 400);
  await save({ action: 'deal', offer: '100000.10', fees: '0.11', debt: '20000', holdback: '1000' });
  assert.equal((await read()).deal.closingCents, 7899999);
  await save({ action: 'procedure', title: 'Dispatch', steps: 'Check truck', responsible: 'Crew lead' });
  const proc = (await read()).procedures[0];
  await save({ action: 'procedure', id: proc.id, title: 'Dispatch', steps: 'Check truck and stock', responsible: 'Crew lead' });
  assert.equal((await read()).procedures[0].version, 2);
  await save({ action: 'stage', stage: 'sold', confirm: 'SOLD' }, 409);
  await save({ action: 'stage', stage: 'deal' });
  await save({ action: 'milestone', key: 'closing', status: 'done', note: 'Confirmed by counsel' });
  await save({ action: 'stage', stage: 'sold' }, 400);
  await save({ action: 'stage', stage: 'sold', confirm: 'SOLD' });
  assert.equal((await read()).current, 'sold');
  await save({ action: 'milestone', key: 'closing', status: 'open' }, 409);
  await save({ action: 'stage', stage: 'deal' });
  await save({ action: 'milestone', key: 'closing', status: 'open' });
  assert.equal((await read()).current, 'deal');
  assert.equal((await read(sibling)).procedures.length, 0);
  assert.doesNotMatch((await web.get(path + '/summary.json?project=' + project)).body, /Check truck|7899999|Confirmed by/);
});

test('workspace role and entitlements guard every route', async () => {
  await q("UPDATE users SET role='member' WHERE id=? AND workspace_id=?", [owner.userId, owner.workspaceId]);
  for (const res of [await web.get(url()), await web.get(path + '/summary.json?project=' + project), await post({ action: 'stage', stage: 'sold' })]) {
    assert.ok([403,404].includes(res.statusCode), String(res.statusCode));
  }
  await q("UPDATE users SET role='owner' WHERE id=? AND workspace_id=?", [owner.userId, owner.workspaceId]);
  await setWorkspaceApps(owner.workspaceId, ['field'], { status: 'canceled' });
  assert.equal((await web.get(url())).statusCode, 403);
  assert.ok(!(await web.get('/ros/grow?project=' + project)).body.includes(url()));
});
