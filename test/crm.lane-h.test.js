// test/crm.lane-h.test.js - W4.7/W4.8 lane H. One end-to-end walk per usage scenario, plus every flag-off check.
//  1. Office manager drips a storm-follow-up list into a workflow, pauses it, resumes it, and reads who was skipped (bulk jobs, 093/095/096)
//  2. Owner opens the workflow map before changing a workflow (023)
//  3. A script or agent lists workflows and adds / removes a contact through the API (418/419)
//  4. An estimator colours a contact note (099)
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.lane-h.test.js. Names are fixtures; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

// The navigation entries are read from the environment once at start (like every flagged tool); the flags themselves are switched at run time.
process.env.CRM_BULK_JOBS = '1'; process.env.CRM_WORKFLOW_MAP = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tx, createContact, addNote } = await import('../src/crm/store.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const wf = await import('../src/crm/workflows.js');
const bj = await import('../src/crm/bulk-jobs-w48.js');
const wm = await import('../src/crm/workflow-map-w48.js');
const nl = await import('../src/crm/note-labels-w48.js');

const FLAGS = ['bulkJobs', 'workflowMap', 'workflowApi', 'noteLabels'];
let app;
const setFlags = (on) => { for (const k of FLAGS) config.crm[k] = on; };
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { setFlags(false); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); setFlags(false); });

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner-h-${seq}@example.com`, password: 'longenough123', workspaceName: `WS h ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `h-${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const contact = (name) => tx((db) => createContact(db, scope, { name, email: `${name.replace(/\W/g, '').toLowerCase()}-${seq}@example.com` }));
  // A published workflow with one tag step; extra steps can be passed in.
  const workflow = async (name, steps = [{ id: 's1', type: 'add_contact_tag', config: { tag: 'followed-up' } }]) => {
    const { id } = await wf.createWorkflow(scope, { name, definition: { trigger: { type: 'manual', filters: {} }, steps } });
    await wf.publish(scope, { workflow_id: id });
    return id;
  };
  return { workspaceId, projectId, userId, scope, b, contact, workflow };
}

test('flags off: pages and API answer as before (no bulk jobs page, no map, no workflow API, no label control)', async () => {
  const t = await tenant();
  const c = await t.contact('Pat Off');
  const w = await t.workflow('Follow up');
  assert.equal((await t.b.get(`/crm/bulk-jobs?project=${t.projectId}`)).statusCode, 404);
  assert.equal((await t.b.get(`/crm/workflow-map?project=${t.projectId}`)).statusCode, 404);
  await assert.rejects(() => nl.setNoteLabel(t.scope, { note_id: 1, color: 'red' }), /Not available/);
  const n = await addNote(t.scope, { contact_id: c.id, body: 'Roof leak at the back door' });
  const page = await t.b.get(`/crm/contacts?project=${t.projectId}&contact=${c.id}`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /set-note-label/);
  const j = await q('SELECT 1 FROM crm_bulk_jobs'); assert.equal(j.length, 0);
  void w; void n;
});

test('D-A3-093: review and restore the exact deletion from a bulk run, never unrelated or later deletes', async () => {
  const t = await tenant();
  const a = await t.contact('Bulk Member One');
  const b = await t.contact('Bulk Member Two');
  const unrelated = await t.contact('Other Deletion');
  const preFlag = await t.contact('Legacy Deletion');
  const route = `/crm/contacts?project=${t.projectId}`;
  const api = `${route}&format=json`;
  const runPage = (id) => `${route}&tab=restore&bulk_run=${id}`;
  const bulk = (ids) => t.b.post(api, { action: 'bulk', op: 'delete', ids, confirm: '1' });
  const single = (contact_id) => t.b.post(api, { action: 'delete-contact', contact_id, confirm: '1' });

  assert.equal((await bulk([preFlag.id])).statusCode, 200);
  const old = await one("SELECT id FROM crm_bulk_runs WHERE project_id=? AND op='delete'", [t.projectId]);
  assert.doesNotMatch((await t.b.get(runPage(old.id))).body, /Contact membership was not recorded/);
  assert.equal((await single(unrelated.id)).statusCode, 200);

  setFlags(true);
  assert.match((await t.b.get(runPage(old.id))).body, /Contact membership was not recorded/);
  const deleted = await bulk([a.id, b.id]);
  assert.equal(deleted.statusCode, 200, deleted.body.slice(0, 250));
  const run = await one("SELECT id FROM crm_bulk_runs WHERE project_id=? AND op='delete' ORDER BY id DESC LIMIT 1", [t.projectId]);
  const review = await t.b.get(runPage(run.id));
  assert.equal(review.statusCode, 200);
  assert.match(review.body, /Bulk Member One/);
  assert.match(review.body, /Bulk Member Two/);
  assert.doesNotMatch(review.body, /Other Deletion|Legacy Deletion/);
  assert.match((await t.b.get(`${route}&tab=bulk`)).body, /Review deleted contacts/);
  const restore = (contact_id) => t.b.post(api, { action: 'restore-contact', contact_id, bulk_run: run.id, tab: 'restore' });
  assert.equal((await restore(unrelated.id)).statusCode, 409);
  assert.equal((await restore(a.id)).statusCode, 200);
  assert.equal((await single(a.id)).statusCode, 200);
  assert.equal((await restore(a.id)).statusCode, 409, 'a stale bulk run may not restore a later deletion');
  const second = await t.b.get(runPage(run.id));
  assert.match(second.body, /Bulk Member Two/);
  assert.doesNotMatch(second.body, /Bulk Member One/);
  const other = await tenant();
  const foreign = await other.b.get(`/crm/contacts?project=${other.projectId}&tab=restore&bulk_run=${run.id}`);
  assert.equal(foreign.statusCode, 404);
  assert.doesNotMatch(foreign.body, /Bulk Member Two/);
  assert.equal((await restore(b.id)).statusCode, 200);
  assert.match((await t.b.get(runPage(run.id))).body, /No contacts are still deleted from this run/);
});

test('scenario 1: office manager drips a list into a workflow, pauses, resumes, and reads the skipped contacts', async () => {
  setFlags(true);
  const t = await tenant();
  const w = await t.workflow('Storm follow-up');
  const people = [];
  for (const n of ['Ann One', 'Bo Two', 'Cy Three', 'Di Four', 'Ed Five']) people.push(await t.contact(n));
  // The page is useful on first open: form and an empty state.
  const first = await t.b.get(`/crm/bulk-jobs?project=${t.projectId}`);
  assert.equal(first.statusCode, 200, first.body.slice(0, 200));
  assert.match(first.body, /Storm follow-up/); // the published workflow is offered
  assert.match(first.body, /New job/);
  // Drip: 2 every 10 minutes, starting now.
  const made = await bj.createJob(t.scope, { name: 'March list', workflow_id: w, contact_ids: people.map((p) => p.id), batch_size: 2, interval_minutes: 10 });
  assert.equal(made.total, 5);
  const t0 = Date.now();
  let r = await bj.processDue(t.workspaceId, { now: t0 });
  assert.equal(r.enrolled, 2);
  let job = (await bj.listJobs(t.scope))[0];
  assert.equal(job.status, 'running'); assert.equal(job.pending, 3); assert.equal(job.enrolled, 2);
  assert.equal(job.minutes_left, 10, 'two more batches: 3 contacts at 2 per batch leaves one 10-minute gap after the next');
  // Not due again until the interval passes.
  r = await bj.processDue(t.workspaceId, { now: t0 + 60000 });
  assert.equal(r.jobs, 0);
  // Pause: nothing runs even when due. A contact is deleted meanwhile.
  await bj.pauseJob(t.scope, { job_id: made.id });
  await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=? AND workspace_id=?', [people[3].id, t.workspaceId]);
  r = await bj.processDue(t.workspaceId, { now: t0 + 11 * 60000 });
  assert.equal(r.jobs, 0);
  await bj.resumeJob(t.scope, { job_id: made.id });
  await q('UPDATE crm_bulk_jobs SET next_at=? WHERE id=?', [new Date(t0), made.id]);
  r = await bj.processDue(t.workspaceId, { now: t0 + 12 * 60000 });
  assert.equal(r.enrolled + r.skipped + r.failed, 2);
  await q('UPDATE crm_bulk_jobs SET next_at=? WHERE id=?', [new Date(t0), made.id]);
  r = await bj.processDue(t.workspaceId, { now: t0 + 30 * 60000 });
  job = (await bj.listJobs(t.scope))[0];
  assert.equal(job.status, 'done'); assert.equal(job.pending, 0);
  assert.equal(job.enrolled + job.skipped + job.failed, 5);
  assert.equal(job.failed, 1, 'the deleted contact is the one problem');
  const problems = await bj.jobProblems(t.scope, made.id);
  assert.equal(problems.length, 1); assert.match(problems[0].reason, /not found/i);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND workspace_id=?", [w, t.workspaceId])).n), job.enrolled);
  // The page shows the finished job and its problem list.
  const page = await t.b.get(`/crm/bulk-jobs?project=${t.projectId}&job=${made.id}`);
  assert.match(page.body, /March list/); assert.match(page.body, /not found/i);
  // Scheduled start: nothing runs before the time, and a far-future start inside a year is accepted, beyond is refused.
  const later = await bj.createJob(t.scope, { workflow_id: w, contact_ids: [people[0].id], start_at: new Date(t0 + 60 * 86400000).toISOString(), interval_minutes: 0 });
  assert.equal((await bj.processDue(t.workspaceId, { now: t0 + 3600000 })).jobs, 0);
  await bj.cancelJob(t.scope, { job_id: later.id });
  assert.equal((await bj.listJobs(t.scope, { status: 'cancelled' })).length, 1);
  await assert.rejects(() => bj.createJob(t.scope, { workflow_id: w, contact_ids: [people[0].id], start_at: new Date(t0 + 400 * 86400000).toISOString() }), /within 365 days/);
  await assert.rejects(() => bj.createJob(t.scope, { workflow_id: w, contact_ids: [people[0].id], interval_minutes: 2 }), /at least 5 minutes/);
});

test('bulk jobs: another workspace and another project see nothing, and a draft workflow is refused', async () => {
  setFlags(true);
  const a = await tenant(); const other = await tenant();
  const w = await a.workflow('Mine'); const c = await a.contact('Pat Mine');
  const made = await bj.createJob(a.scope, { workflow_id: w, contact_ids: [c.id], interval_minutes: 0 });
  assert.equal((await bj.listJobs(other.scope)).length, 0);
  await assert.rejects(() => bj.pauseJob(other.scope, { job_id: made.id }), /not found/i);
  await assert.rejects(() => bj.jobProblems(other.scope, made.id), /not found/i);
  const sameWsOtherProject = { ...a.scope, projectId: Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second-h.example'])).insertId) };
  assert.equal((await bj.listJobs(sameWsOtherProject)).length, 0);
  await assert.rejects(() => bj.createJob(other.scope, { workflow_id: w, contact_ids: [c.id] }), /not found/i);
  const draft = (await wf.createWorkflow(a.scope, { name: 'Unpublished' })).id;
  await assert.rejects(() => bj.createJob(a.scope, { workflow_id: draft, contact_ids: [c.id] }), /Publish this workflow/);
});

test('scenario 2: owner opens the workflow map and sees which workflow adds to which, and a broken link', async () => {
  setFlags(true);
  const t = await tenant();
  const target = await t.workflow('Review ask');
  const source = await t.workflow('Job done', [{ id: 's1', type: 'add_to_workflow', config: { workflow_id: String(target) } }, { id: 's2', type: 'add_to_workflow', config: { workflow_id: '999999' } }]);
  const m = await wm.workflowMap(t.scope);
  assert.equal(m.total, 2);
  assert.equal(m.edges.length, 2);
  const good = m.edges.find((e) => e.from === source && e.to === target);
  assert.ok(good && good.kind === 'add' && good.step === 1);
  assert.ok(m.edges.find((e) => e.to === 999999).to_missing);
  assert.equal(m.nodes.find((n) => n.id === target).in, 1);
  assert.equal((await wm.workflowMap(t.scope, { search: 'review' })).shown, 1);
  assert.equal((await wm.workflowMap(t.scope, { linkedOnly: true })).shown, 2);
  const page = await t.b.get(`/crm/workflow-map?project=${t.projectId}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /Review ask/); assert.match(page.body, /missing workflow/);
  // Another workspace sees none of it.
  const other = await tenant();
  assert.equal((await wm.workflowMap(other.scope)).total, 0);
});

async function apiKey(t, scopes) {
  const mint = await t.b.post('/settings/api-keys', { name: `k-${scopes.join('-')}`, scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [t.workspaceId]);
  return { authorization: `Bearer ${key}` };
}
test('scenario 3: a script lists workflows and adds then removes a contact through the API', async () => {
  const t = await tenant();
  const c = await t.contact('Pat Api'); const w = await t.workflow('Follow up');
  const read = await apiKey(t, ['read']); const write = await apiKey(t, ['read', 'run', 'write']);
  const call = (H, method, url, payload) => app.inject({ method, url, headers: H, payload });
  // Off: 404, and the index does not list the routes.
  assert.equal((await call(read, 'GET', '/api/v1/ghl/workflows/')).statusCode, 404);
  assert.doesNotMatch((await call(read, 'GET', '/api/v1/ghl')).body, /workflow/);
  setFlags(true);
  const list = await call(read, 'GET', `/api/v1/ghl/workflows/?locationId=${t.projectId}`);
  assert.equal(list.statusCode, 200, list.body);
  const got = list.json().workflows.find((x) => x.id === String(w));
  assert.equal(got.status, 'published'); assert.equal(got.name, 'Follow up');
  assert.equal((await call(read, 'POST', `/api/v1/ghl/contacts/${c.id}/workflow/${w}`)).statusCode, 403, 'a read key cannot write');
  const add = await call(write, 'POST', `/api/v1/ghl/contacts/${c.id}/workflow/${w}`);
  assert.equal(add.statusCode, 200, add.body);
  assert.equal(add.json().enrolled, true);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=?', [w, c.id])).n), 1);
  const del = await call(write, 'DELETE', `/api/v1/ghl/contacts/${c.id}/workflow/${w}`);
  assert.equal(del.statusCode, 200, del.body);
  // Foreign ids answer 404.
  const o = await tenant(); const oc = await o.contact('Pat Other');
  assert.equal((await call(write, 'POST', `/api/v1/ghl/contacts/${oc.id}/workflow/${w}`)).statusCode, 404);
  assert.equal((await call(write, 'POST', `/api/v1/ghl/contacts/${c.id}/workflow/999999`)).statusCode, 404);
});

test('scenario 4: an estimator colours a note; other colours and other people are refused', async () => {
  setFlags(true);
  const t = await tenant();
  const c = await t.contact('Pat Note');
  const n = await addNote(t.scope, { contact_id: c.id, body: '<b>Gutter</b> sag on north side' });
  assert.deepEqual(await nl.setNoteLabel(t.scope, { note_id: n.id, color: 'red' }), { id: Number(n.id), color: 'red' });
  await assert.rejects(() => nl.setNoteLabel(t.scope, { note_id: n.id, color: 'red;x' }), /Choose one of/);
  const page = await t.b.get(`/crm/contacts?project=${t.projectId}&contact=${c.id}`);
  assert.match(page.body, /set-note-label/); assert.match(page.body, /#c0392b/);
  await nl.setNoteLabel(t.scope, { note_id: n.id, color: '' });
  assert.equal((await one('SELECT label_color AS l FROM crm_notes WHERE id=?', [n.id])).l, '');
  const member = { ...t.scope, userId: t.userId + 999, role: 'member' };
  await assert.rejects(() => nl.setNoteLabel(member, { note_id: n.id, color: 'blue' }), /author or an admin/);
  const o = await tenant();
  await assert.rejects(() => nl.setNoteLabel(o.scope, { note_id: n.id, color: 'blue' }), /not found/i);
});
