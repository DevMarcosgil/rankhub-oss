// fix-board-move-filter (2026-10-07, Marcos's report): after a Move on the Job Board the page came back filtered to the
// job's NEW status (every other column 0, KPIs counting one column) until the next plain load. The posted form's
// `status` was read as the board's ?status= filter because the tool runner merges the body into req.query.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'board@example.com', password: 'longenough123', workspaceName: 'Board Co', plan: 'internal' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'board.example'])).insertId;
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, projectId, b };
}
const colCounts = (json) => Object.fromEntries((json.columns || []).map(c => [c.status, c.count != null ? c.count : (json.jobs || []).filter(j => j.status === c.status).length]));

test('a Move does not turn the posted status into the board filter: the redirect and the board keep every column', async () => {
  const t = await tenant();
  const a = await field.createJobTx(t.scope, { customer_name: 'A Submitted', address: '1 Elm St', status: 'Bid Submitted' });
  await field.createJobTx(t.scope, { customer_name: 'B Submitted', address: '2 Elm St', status: 'Bid Submitted' });
  await field.createJobTx(t.scope, { customer_name: 'C Needs', address: '3 Elm St', status: 'Needs Bid' });

  // the browser form: POST to the board URL (no filter in the URL), the body names the job and its new status
  const r = await t.b.post(`/field/board?project=${t.projectId}`, { action: 'move', job_id: String(a.id), status: 'Needs Bid', expected_status: 'Bid Submitted' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const back = new URL(r.headers.location, 'http://rankhub.local');
  assert.equal(back.pathname, '/field/board');
  assert.equal(back.searchParams.get('status'), null, `the redirect must not filter the board by the new status: ${r.headers.location}`);
  assert.equal(back.searchParams.get('job_id'), null);
  assert.equal(back.searchParams.get('saved'), 'move');

  // the board the browser lands on shows every column with its real count
  const page = await t.b.get(`/field/board?format=json&project=${t.projectId}&saved=move`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 300));
  const counts = colCounts(page.json().extra); // the board's view model lives under extra
  assert.equal(counts['Needs Bid'], 2, 'the moved job joined Needs Bid');
  assert.equal(counts['Bid Submitted'], 1, 'the other submitted bid is still counted (this read 0 before the fix)');

  // a filter that IS in the URL still survives the move
  const r2 = await t.b.post(`/field/board?project=${t.projectId}&search=Elm`, { action: 'move', job_id: String(a.id), status: 'Bid Submitted', expected_status: 'Needs Bid' });
  assert.equal(r2.statusCode, 302, r2.body.slice(0, 300));
  const back2 = new URL(r2.headers.location, 'http://rankhub.local');
  assert.equal(back2.searchParams.get('search'), 'Elm', 'URL filters are kept');
  assert.equal(back2.searchParams.get('status'), null);
});

test('switching and sorting board layouts, then posting a card status, preserves the active filters', async () => {
  const { b, scope, projectId } = await tenant();
  const job = await field.createJobTx(scope, { customer_name: 'Board Neighbor', address: '5 Elm St', status: 'Bid Submitted' });
  const read = async path => {
    const res = await b.get(path);
    assert.equal(res.statusCode, 200, res.body.slice(0, 400));
    return load(res.body);
  };
  const url = value => new URL(value, 'http://rankhub.local');
  const filters = `search=Elm&status=Bid+Submitted&no_address=0&project=${projectId}`;
  const board = await read(`/field/board?${filters}`);
  const listLink = board('.crm-tabs a').filter((_, el) => board(el).text() === 'List view').attr('href');
  assert.equal(url(listLink).searchParams.get('search'), 'Elm');
  const list = await read(listLink);
  const sortLink = list('.field-list-grid thead a').first().attr('href');
  assert.equal(url(sortLink).searchParams.get('status'), 'Bid Submitted');
  const action = board(`.field-card[data-job="${job.id}"] .field-card-status form`).attr('action');
  assert.equal(url(action).searchParams.get('status'), 'Bid Submitted');
  const moved = await b.post(action, { action: 'move', job_id: String(job.id), status: 'Needs Bid', expected_status: 'Bid Submitted' });
  assert.equal(moved.statusCode, 302);
  assert.equal(url(moved.headers.location).searchParams.get('status'), 'Bid Submitted');
});

test('My jobs keeps the table and row actions in sync with the assigned jobs', async () => {
  const { b, scope, projectId } = await tenant();
  await field.createJobTx(scope, { customer_name: 'Unassigned Neighbor', address: '6 Elm St' });
  const res = await b.get(`/field/board?project=${projectId}&format=json&view=list&mine=1`);
  assert.equal(res.statusCode, 200, res.body);
  const board = res.json().extra;
  assert.deepEqual(board.jobs, []);
  assert.deepEqual(board.list_grid.rows, []);
  assert.deepEqual(board.row_actions, {});
});
