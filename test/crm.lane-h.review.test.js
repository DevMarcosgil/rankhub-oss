// test/crm.lane-h.review.test.js - lane H review fixes: bulk job cancel/pause mid-batch, failed-job resume, list cap, date pause,
// map filter keeps links, workflow API folder rights and assigned-only. Needs MariaDB. Names are fixtures; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const bj = await import('../src/crm/bulk-jobs-w48.js');
const wm = await import('../src/crm/workflow-map-w48.js');
const { saveSmartList } = await import('../src/crm/depth.js');
const { workflowRoutes } = await import('../src/api/workflow-w48.js');

const FLAGS = ['bulkJobs', 'workflowMap', 'workflowApi', 'workflowDatePauses'];
const setFlags = (on) => { for (const k of FLAGS) config.crm[k] = on; };
before(() => assert.ok(ok, 'test database must be available'));
after(async () => { setFlags(false); await closePool(); });
beforeEach(async () => { await resetTables(); setFlags(true); });

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `owner-hr-${seq}@example.com`, password: 'longenough123', workspaceName: `WS hr ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `hr-${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = (name) => tx((db) => createContact(db, scope, { name, email: `${name.replace(/\W/g, '').toLowerCase()}-${seq}@example.com` }));
  const workflow = async (name, steps = [{ id: 's1', type: 'add_contact_tag', config: { tag: 'followed-up' } }]) => {
    const { id } = await wf.createWorkflow(scope, { name, definition: { trigger: { type: 'manual', filters: {} }, steps } });
    await wf.publish(scope, { workflow_id: id });
    return id;
  };
  const people = async (n) => { const out = []; for (let i = 0; i < n; i++) out.push(await contact(`Person Num${i}x`)); return out; };
  return { workspaceId, projectId, userId, scope, contact, workflow, people };
}
const due = (t, id) => q('UPDATE crm_bulk_jobs SET next_at=? WHERE id=?', [new Date(Date.now() - 1000), id]);

// A trigger plays the person who presses Pause or Cancel right after the first contact of a batch is enrolled.
async function pressAfterFirstEnrol(action) {
  await q('DROP TRIGGER IF EXISTS lane_h_press');
  const body = action === 'cancel'
    ? "UPDATE crm_bulk_jobs SET skipped = skipped + (SELECT COUNT(*) FROM crm_bulk_job_items WHERE status='pending'), status='cancelled'; UPDATE crm_bulk_job_items SET status='skipped', reason='Job cancelled' WHERE status='pending';"
    : "UPDATE crm_bulk_jobs SET status='paused';";
  await q(`CREATE TRIGGER lane_h_press AFTER INSERT ON crm_workflow_runs FOR EACH ROW BEGIN ${body} END`);
}
const dropPress = () => q('DROP TRIGGER IF EXISTS lane_h_press');

test('bulk job: Cancel pressed while a batch runs stops the rest and keeps the counts equal to the job', async () => {
  const t = await tenant();
  const w = await t.workflow('Storm'); const ps = await t.people(4);
  const made = await bj.createJob(t.scope, { workflow_id: w, contact_ids: ps.map((p) => p.id), interval_minutes: 0 });
  await pressAfterFirstEnrol('cancel');
  try { await bj.processDue(t.workspaceId); } finally { await dropPress(); }
  const job = (await bj.listJobs(t.scope))[0];
  assert.equal(job.status, 'cancelled');
  assert.equal(job.enrolled, 1, 'only the contact already in flight was added');
  assert.equal(job.enrolled + job.skipped + job.failed, job.total, 'counts add up to the job, none twice');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w])).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_bulk_job_items WHERE job_id=? AND status='skipped'", [made.id])).n), 3, 'cancelled contacts stay skipped');
});

test('bulk job: Pause pressed while a batch runs stops it, keeps the rest waiting, and Resume finishes them', async () => {
  const t = await tenant();
  const w = await t.workflow('Storm'); const ps = await t.people(3);
  const made = await bj.createJob(t.scope, { workflow_id: w, contact_ids: ps.map((p) => p.id), interval_minutes: 0 });
  await pressAfterFirstEnrol('pause');
  try { await bj.processDue(t.workspaceId); } finally { await dropPress(); }
  let job = (await bj.listJobs(t.scope))[0];
  assert.equal(job.status, 'paused'); assert.equal(job.enrolled, 1); assert.equal(job.pending, 2);
  await bj.resumeJob(t.scope, { job_id: made.id });
  await due(t, made.id);
  await bj.processDue(t.workspaceId);
  job = (await bj.listJobs(t.scope))[0];
  assert.equal(job.status, 'done'); assert.equal(job.enrolled, 3);
});

test('bulk job: a workflow that stops taking contacts fails the job, lists who was not reached, and Resume restarts it', async () => {
  const t = await tenant();
  const w = await t.workflow('Drip'); const ps = await t.people(3);
  const made = await bj.createJob(t.scope, { workflow_id: w, contact_ids: ps.map((p) => p.id), batch_size: 1, interval_minutes: 10 });
  await wf.setStatus(t.scope, { workflow_id: w, status: 'paused' }).catch(async () => { await q("UPDATE crm_workflows SET status='paused' WHERE id=?", [w]); });
  await bj.processDue(t.workspaceId);
  let job = (await bj.listJobs(t.scope))[0];
  assert.equal(job.status, 'failed'); assert.equal(job.pending, 3);
  assert.equal((await bj.jobStats([job])).waiting, 3);
  const problems = await bj.jobProblems(t.scope, made.id);
  assert.equal(problems.length, 3); assert.match(problems[0].reason, /^Job stopped: /);
  await q("UPDATE crm_workflows SET status='published' WHERE id=?", [w]);
  await bj.resumeJob(t.scope, { job_id: made.id });
  await due(t, made.id);
  const r = await bj.processDue(t.workspaceId);
  assert.equal(r.enrolled, 1);
  job = (await bj.listJobs(t.scope))[0];
  assert.equal(job.status, 'running'); assert.equal(job.last_error, '');
  await bj.cancelJob(t.scope, { job_id: made.id });
});

test('bulk job: a smart list over 1,000 contacts is refused, not cut', async () => {
  const t = await tenant();
  const w = await t.workflow('Big');
  const rows = []; for (let i = 0; i < 1001; i++) rows.push([t.workspaceId, t.projectId, `Bulk ${i}`]);
  for (let i = 0; i < rows.length; i += 250) {
    const part = rows.slice(i, i + 250);
    await q(`INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES ${part.map(() => '(?,?,?)').join(',')}`, part.flat());
  }
  const list = await saveSmartList(t.scope, { name: 'Everyone', filters: {} });
  await assert.rejects(() => bj.createJob(t.scope, { workflow_id: w, list_id: list.id }), /This list has 1001 contacts; a job holds up to 1000/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_bulk_jobs')).n), 0);
});

test('bulk job: a date pause keeps contacts waiting instead of skipping them', async () => {
  const t = await tenant();
  const w = await t.workflow('Holiday'); const ps = await t.people(2);
  const made = await bj.createJob(t.scope, { workflow_id: w, contact_ids: ps.map((p) => p.id), interval_minutes: 0 });
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  await q('INSERT INTO crm_workflow_pauses (workspace_id, project_id, name, starts_on, ends_on, repeat_yearly, workflow_ids) VALUES (?,?,?,?,?,0,?)', [t.workspaceId, t.projectId, 'Holiday week', day(-2), day(2), JSON.stringify([w])]);
  const r = await bj.processDue(t.workspaceId);
  assert.equal(r.skipped, 0); assert.equal(r.enrolled, 0);
  let job = (await bj.listJobs(t.scope))[0];
  assert.equal(job.pending, 2); assert.match(job.last_error, /date pause "Holiday week"/); assert.equal(job.skipped, 0);
  assert.ok(new Date(job.next_at).getTime() > Date.now() + 30 * 60000);
  await q('DELETE FROM crm_workflow_pauses WHERE workspace_id=?', [t.workspaceId]);
  await due(t, made.id);
  assert.equal((await bj.processDue(t.workspaceId)).enrolled, 2);
});

test('workflow map: search and status filters keep the links of the workflows that stay', async () => {
  const t = await tenant();
  const review = await t.workflow('Review ask'); const nurture = await t.workflow('Nurture');
  const done = await t.workflow('Job done', [{ id: 's1', type: 'add_to_workflow', config: { workflow_id: String(review) } }]);
  await wf.saveDraft?.(t.scope, {}).catch(() => {});
  await q('UPDATE crm_workflows SET draft_definition=? WHERE id=? AND workspace_id=?', [JSON.stringify({ steps: [{ id: 's1', type: 'add_to_workflow', config: { workflow_id: String(nurture) } }] }), review, t.workspaceId]);
  const m = await wm.workflowMap(t.scope, { search: 'review' });
  assert.equal(m.shown, 1); assert.equal(m.edges.length, 2, 'the link in and the link out both stay');
  assert.deepEqual(m.linked.map((n) => n.name).sort(), ['Job done', 'Nurture']);
  assert.ok(m.edges.some((e) => e.from === done && e.to === review));
  const none = wm.filterMap(wm.buildMap([{ id: 1, name: 'A', status: 'draft' }, { id: 2, name: 'B', status: 'published' }], new Map([[1, { steps: [{ type: 'add_to_workflow', config: { workflow_id: '2' } }] }]])), { status: 'published' });
  assert.equal(none.edges.length, 1); assert.equal(none.linked[0].name, 'A');
});

// The API handlers, called with a member scope (no HTTP layer needed).
function apiHandlers(scope) {
  const fail = (code, _c, msg) => { const e = new Error(msg); e.statusCode = code; throw e; };
  const routes = workflowRoutes({ scopeFor: async () => ({ scope }), scopeOfRecord: async () => ({ scope }), audit: async () => {}, fail, loc: () => scope.projectId });
  return Object.fromEntries(routes.map(([m, , h]) => [m, h]));
}
test('workflow API DELETE: a restricted folder answers like the POST, and the runs stay', async () => {
  const t = await tenant();
  const w = await t.workflow('Secret flow'); const c = await t.contact('Pat Sec');
  const mUser = Number((await q("INSERT INTO users (workspace_id, email, password_hash, role, name) VALUES (?,?,?,?,?)", [t.workspaceId, `m-hr-${seq}@example.com`, 'x', 'member', 'Mem'])).insertId);
  await q("UPDATE crm_workflows SET folder='Hidden' WHERE id=?", [w]);
  await q("INSERT INTO crm_workflow_folders (workspace_id, project_id, name, restricted) VALUES (?,?,?,1)", [t.workspaceId, t.projectId, 'Hidden']);
  await wf.enrollManual(t.scope, { workflow_id: w, contact_ids: [c.id], source: 'test' });
  const member = { ...t.scope, userId: mUser, role: 'member' };
  const h = apiHandlers(member);
  const req = { params: { contactId: String(c.id), workflowId: String(w) }, query: {}, body: {} };
  await assert.rejects(() => h.DELETE(req), (e) => e.statusCode === 403);
  await assert.rejects(() => h.POST(req), (e) => e.statusCode === 403);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND status IN ('active','waiting','completed')", [w])).n) >= 1, true);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND status='cancelled'", [w])).n), 0);
  // The owner still can.
  const del = await apiHandlers(t.scope).DELETE(req);
  assert.equal(del.succeded, true);
});

test('workflow API: a login limited to its own records gets 404 on add and remove for another rep\'s contact', async () => {
  const t = await tenant();
  const w = await t.workflow('Flow'); const c = await t.contact('Pat Other');
  const mUser = Number((await q("INSERT INTO users (workspace_id, email, password_hash, role, name) VALUES (?,?,?,?,?)", [t.workspaceId, `a-hr-${seq}@example.com`, 'x', 'member', 'Rep'])).insertId);
  const role = Number((await q("INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)", [t.workspaceId, 'Own only', JSON.stringify(['crm.assigned_only'])])).insertId);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, mUser, role]);
  const h = apiHandlers({ ...t.scope, userId: mUser, role: 'member' });
  const req = { params: { contactId: String(c.id), workflowId: String(w) }, query: {}, body: {} };
  await assert.rejects(() => h.POST(req), (e) => e.statusCode === 404);
  await assert.rejects(() => h.DELETE(req), (e) => e.statusCode === 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w])).n), 0);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [mUser, c.id]);
  assert.equal((await apiHandlers({ ...t.scope, userId: mUser, role: 'member' }).POST(req)).enrolled, true);
});

test('workflow API GET: version is the stored published version number, null while unpublished, never invented', async () => {
  const t = await tenant();
  const w = await t.workflow('Versioned');
  await wf.publish(t.scope, { workflow_id: w }); await wf.publish(t.scope, { workflow_id: w });
  const stored = Number((await one('SELECT v.version AS n FROM crm_workflows x JOIN crm_workflow_versions v ON v.id=x.published_version_id WHERE x.id=?', [w])).n);
  const d = await wf.createWorkflow(t.scope, { name: 'Never published', definition: { trigger: { type: 'manual', filters: {} }, steps: [] } });
  const h = apiHandlers(t.scope);
  const out = (await h.GET({ params: {}, query: {}, body: {} })).workflows;
  const got = out.find((x) => x.id === String(w)); const draft = out.find((x) => x.id === String(d.id));
  assert.ok(stored >= 2, `fixture should have several versions, has ${stored}`);
  assert.equal(got.version, stored);
  assert.equal(draft.version, null);
});
