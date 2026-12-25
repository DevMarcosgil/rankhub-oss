// test/crm.workflow-w46.history.db.test.js - GHL parity W4.6, row D-A3-025 (every workflow a contact entered) against the test
// database (CI). Flag off: no Contact trace tab, the tab name is just the list. Flag on: the runs of one contact, the step each
// reached and what it did; a restricted folder's runs are not shown to a person who may not open it; a trashed workflow's run is
// shown and marked; another contact, another project and another workspace are refused; a login limited to its own records
// (the owner filter, forceCrmOwn) cannot read another owner's contact. Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const hist = await import('../src/crm/workflow-contact-history.js');
const folders = await import('../src/crm/workflow-folders.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.workflowContactHistory = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.workflowContactHistory = false; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = async (name, owner = userId, pid = projectId, ws = workspaceId) => (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, owner_id) VALUES (?,?,?,?,?)', [ws, pid, name, `${name.toLowerCase().replace(/\W/g, '')}@example.com`, owner])).insertId;
  const workflow = async (name, folder, { deleted = false } = {}) => (await q(
    `INSERT INTO crm_workflows (workspace_id, project_id, name, folder, status, draft_definition, trigger_type, deleted_at) VALUES (?,?,?,?,'live','{}','manual',${deleted ? 'NOW()' : 'NULL'})`,
    [workspaceId, projectId, name, folder])).insertId;
  const run = async (wid, cid, { status = 'done', step = 'end', pid = projectId, ws = workspaceId } = {}) => (await q(
    "INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status, current_step, seq) VALUES (?,?,?,1,?,?,'manual','{}',?,?,2)",
    [ws, pid, wid, cid, `k${Math.random()}`, status, step])).insertId;
  const log = async (rid, seq, stepId, type, outcome, detail = '') => q('INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail) VALUES (?,?,?,?,?,?,?,?)', [workspaceId, projectId, rid, seq, stepId, type, outcome, detail]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, projectId, userId, scope, contact, workflow, run, log, b, page: (extra = '') => b.get(`/crm/workflows?project=${projectId}&tab=contact${extra}`) };
}

test('D-A3-025 flag off: no Contact trace tab, and the tab name shows the list', async () => {
  const a = await tenant('w46-hist-off@example.com');
  const cid = await a.contact('Ana');
  const r = await a.page(`&contact_id=${cid}`);
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /Contact trace|Contact number|Trace one contact/);
  assert.equal(hist.contactHistoryOn(), false);
});

test('D-A3-025 flag on: the contact\'s runs, the step each reached, what each step did; hidden and trashed cases', async () => {
  config.crm.workflowContactHistory = true;
  const a = await tenant('w46-hist@example.com');
  const cid = await a.contact('Ana Lopez');
  const other = await a.contact('Ben Other');
  const wNurture = await a.workflow('Nurture', 'Leads');
  const wSecret = await a.workflow('Secret pricing', 'Restricted');
  const wOld = await a.workflow('Old offer', 'Leads', { deleted: true });
  const fid = (await folders.createFolder(a.scope, { name: 'Restricted' })).id;
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [fid]);
  const r1 = await a.run(wNurture, cid, { status: 'active', step: 'wait1' });
  await a.log(r1, 1, 'tag1', 'add_contact_tag', 'done', 'vip');
  await a.log(r1, 2, 'wait1', 'wait', 'waiting', '1 day');
  const r2 = await a.run(wSecret, cid);
  await a.log(r2, 1, 's1', 'send_email', 'done', 'sent');
  const r3 = await a.run(wOld, cid, { status: 'failed', step: 'x' });
  await a.log(r3, 1, 'x', 'draft_sms', 'failed', 'no number');
  await a.run(wNurture, other); // another contact's run is not shown

  // the owner sees all three runs (the trashed one marked), newest first
  const h = await hist.contactWorkflowHistory(a.scope, cid);
  assert.equal(h.contact.name, 'Ana Lopez');
  assert.equal(h.count, 3);
  const byName = Object.fromEntries(h.runs.map((r) => [r.workflow_name, r]));
  assert.equal(byName.Nurture.last_step.step_type, 'wait');
  assert.equal(byName.Nurture.last_step.outcome, 'waiting');
  assert.equal(byName.Nurture.steps_total, 2);
  assert.equal(byName['Old offer'].in_trash, true);
  assert.equal(byName['Old offer'].last_error, '');
  assert.equal(byName['Old offer'].status, 'failed');

  // a person who may not open the restricted folder does not see its run
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-hist-m@example.com', 'x', 'Member', 'member']);
  const member = { workspaceId: a.workspaceId, projectId: a.projectId, userId: m.insertId, role: 'member' };
  const seen = await hist.contactWorkflowHistory(member, cid);
  assert.deepEqual(seen.runs.map((r) => r.workflow_name).sort(), ['Nurture', 'Old offer']);

  // the page shows it, with the log links for live workflows only
  const page = await a.page(`&contact_id=${cid}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Ana Lopez/);
  assert.match(page.body, /Contact trace/);
  assert.match(page.body, /in the trash/);
  assert.match(page.body, new RegExp(`w=${wNurture}&amp;tab=logs&amp;run_id=${r1}|w=${wNurture}&tab=logs&run_id=${r1}`));
  assert.doesNotMatch(page.body, new RegExp(`w=${wOld}&(amp;)?tab=logs`));
  assert.match(page.body, /Secret pricing/); // the owner may open the restricted folder
  assert.doesNotMatch(page.body, /Ben Other/);
  // the member's page does not name the restricted workflow
  const mb = createBrowser(app, { cookie: `rh_session=${session(m.insertId, a.workspaceId)}` });
  const mp = await mb.get(`/crm/workflows?project=${a.projectId}&tab=contact&contact_id=${cid}`);
  assert.equal(mp.statusCode, 200);
  assert.doesNotMatch(mp.body, /Secret pricing/);
  assert.match(mp.body, /Old offer/);
});

test('D-A3-025: another contact, another project, another workspace and an owner-filtered login are refused', async () => {
  config.crm.workflowContactHistory = true;
  const a = await tenant('w46-hist-iso-a@example.com');
  const b = await tenant('w46-hist-iso-b@example.com');
  const cid = await a.contact('Carl');
  const w = await a.workflow('Flow', 'Leads');
  await a.run(w, cid);
  // another workspace: the contact is not found
  await assert.rejects(() => hist.contactWorkflowHistory(b.scope, cid), (e) => e.statusCode === 404);
  // another project of this workspace
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  await assert.rejects(() => hist.contactWorkflowHistory({ ...a.scope, projectId: p2 }, cid), (e) => e.statusCode === 404);
  // a login limited to its own records: a contact owned by someone else is not found
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-hist-own@example.com', 'x', 'Own', 'member']);
  await assert.rejects(() => hist.contactWorkflowHistory({ ...a.scope, userId: m.insertId, role: 'member', forceCrmOwn: true }, cid), (e) => e.statusCode === 404);
  // a contact number that is not a number is a 400 message on the page, not an error page
  config.crm.workflowContactHistory = true;
  const r = await a.page('&contact_id=abc');
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Contact is invalid/);
  // and a contact the other workspace owns shows no history to this one
  const bc = await b.contact('Dora');
  const r2 = await a.page(`&contact_id=${bc}`);
  assert.equal(r2.statusCode, 200);
  assert.match(r2.body, /Contact not found/);
});
