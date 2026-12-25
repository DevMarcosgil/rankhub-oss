// Item 4 (Dec 20, 2026): bulk-actions live filter + the "bulk list doesn't match Needs Bid" report.
// Root cause of the report: NOT a data mismatch — with the board's Status filter applied, the bulk
// list already matched the column exactly (live-verified in both shells); unfiltered, the panel
// listed every job in the project (197) against the 35 in the Needs Bid column, and no item showed
// its stage. The fix: stage chips + search INSIDE the panel over the board's own job set (each item
// now carries its stage), defaulting to the board's applied status filter; select-all touches only
// visible rows; hidden rows are unchecked so they can never be submitted.
// This test pins the invariant the fix relies on: bulk items filtered by a stage deep-equal the
// board's jobs for that stage (same ids, same order), built exactly the way the board handler and
// field-board.ejs build them.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const org = await import('../src/field/jobs-org.js');
const bv = await import('../src/field/board-view.js');
const { filterBulkItems, bulkStages, BULK_MAX } = await import('../public/field-bulk-filter.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Jobs', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const browser = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { workspaceId, projectId: p.insertId, scope, browser };
}

// The board handler's own pipeline (src/tools/field.js): listJobs -> boardOrg -> filterJobs/sortJobs.
async function boardJobs(scope) {
  const all = await field.listJobs(scope, {});
  const o = await org.boardOrg(scope, all, {});
  const viewState = bv.parseViewState({});
  return bv.sortJobs(bv.filterJobs(o.jobs, viewState, { today: field.businessDay().date }), viewState.sort);
}
// field-board.ejs's bulkItems mapping, verbatim shape.
const bulkItemsOf = (jobs) => jobs.filter(j => !j.archived_at).map(j => ({
  id: j.id, status: j.status || '',
  label: [j.structured_job_code || j.job_code, j.customer_name].filter(Boolean).join(' · '),
}));

test('pure filter: stage + search narrow the list; stages list is first-seen order; cap constant matches the server', async () => {
  const items = [
    { id: 1, status: 'Needs Bid', label: '26-01-A · Ann' },
    { id: 2, status: 'Paid', label: '26-02-B · Bob' },
    { id: 3, status: 'Needs Bid', label: '26-03-C · Cat' },
    { id: 4, status: 'Canceled', label: '26-04-D · Dan' },
  ];
  assert.deepEqual(bulkStages(items), ['Needs Bid', 'Paid', 'Canceled']);
  assert.deepEqual(filterBulkItems(items, { stage: 'Needs Bid' }).map(i => i.id), [1, 3]);
  assert.deepEqual(filterBulkItems(items, { query: 'cat' }).map(i => i.id), [3]);
  assert.deepEqual(filterBulkItems(items, { stage: 'Paid', query: 'ann' }).map(i => i.id), []);
  assert.deepEqual(filterBulkItems(items, {}).map(i => i.id), [1, 2, 3, 4]);
  assert.equal(BULK_MAX, 100);
});

test('filtered bulk list equals the board column exactly, for every stage in the fixture', async () => {
  const { scope } = await scopeFor('bulk@example.com');
  const mk = async (name, status) => {
    const j = await field.createJobTx(scope, { customer_name: name });
    if (status && status !== 'Needs Bid') await field.moveJob(scope, { job_id: j.id, status, expected_status: 'Needs Bid' });
    return j;
  };
  await mk('Ann', 'Needs Bid');
  await mk('Bob', 'Bid Submitted');
  await mk('Cat', 'Needs Bid');
  await mk('Dan', 'Paid');
  await mk('Eli', 'Canceled');
  await mk('Fay', 'Bid Submitted');
  const archived = await mk('Gus', 'Needs Bid');
  await field.archiveJob(scope, { job_id: archived.id });

  const jobs = await boardJobs(scope);
  const items = bulkItemsOf(jobs);
  assert.equal(items.length, 6, 'archived job is out of the bulk list, as the template has always done');
  for (const stage of ['Needs Bid', 'Bid Submitted', 'Paid', 'Canceled']) {
    const fromBulk = filterBulkItems(items, { stage }).map(i => Number(i.id));
    const fromBoard = jobs.filter(j => (j.status || '') === stage && !j.archived_at).map(j => Number(j.id));
    assert.deepEqual(fromBulk, fromBoard, `stage ${stage}: bulk == board`);
    assert.ok(fromBulk.length > 0, `stage ${stage} is exercised`);
  }
  // Search composes with the stage chip the same way the board's own search reads a card.
  const searched = filterBulkItems(items, { stage: 'Needs Bid', query: 'cat' }).map(i => Number(i.id));
  const cat = jobs.find(j => j.customer_name === 'Cat');
  assert.deepEqual(searched, [Number(cat.id)]);
});

test('the board page renders the in-panel filter: chips, search, select-all, count, per-item stage, board-filter default', async () => {
  const { projectId, scope, browser } = await scopeFor('bulkrender@example.com');
  await field.createJobTx(scope, { customer_name: 'Render One' });
  const plain = await browser.get(`/field/board?project=${projectId}`);
  assert.equal(plain.statusCode, 200);
  assert.match(plain.body, /data-bulk-filter/);
  assert.match(plain.body, /data-bulk-chip/);
  assert.match(plain.body, /data-bulk-search/);
  assert.match(plain.body, /data-bulk-all/);
  assert.match(plain.body, /data-bulk-count/);
  assert.match(plain.body, /data-bulk-item data-stage="Needs Bid"/);
  assert.match(plain.body, /data-bulk-default-stage=""/);

  const filtered = await browser.get(`/field/board?project=${projectId}&status=${encodeURIComponent('Needs Bid')}`);
  assert.match(filtered.body, /data-bulk-default-stage="Needs Bid"/, 'panel starts on the board\'s applied status filter');
});
