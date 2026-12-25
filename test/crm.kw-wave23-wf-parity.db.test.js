// test/crm.kw-wave23-wf-parity.db.test.js - KW Wave 2 F7: the automation-plan parity pack.
// Failing-first proofs from the sketch:
//  - the template library holds at least 8 original plans; installing one creates a
//    DRAFT workflow that passes the existing dry-run (simulate) unchanged;
//  - a workflow task step with no assignee lands on the workspace default assignee
//    (and stays unassigned when no default is set — the pre-F7 behaviour);
//  - the contact enrollments panel is on by default and the header count reads runs.
// Invented data only; the dry-run sends nothing and installed templates stay drafts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const tpl = await import('../src/crm/workflow-templates.js');
const asg = await import('../src/crm/workflow-assignee.js');
const hist = await import('../src/crm/workflow-contact-history.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  return { workspaceId, projectId, userId, scope };
}
async function member(t, email) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, 'x', 'Member', 'member']);
  const userId = Number(u.insertId);
  await q('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?,?,?)', [t.workspaceId, userId, 'member']);
  return userId;
}

test('the library holds at least 8 original templates and every one validates', async () => {
  const list = tpl.listTemplates();
  assert.ok(list.length >= 8, `expected at least 8 templates, got ${list.length}`);
  for (const t of tpl.TEMPLATES) {
    const def = wf.validateDefinition(t.definition);
    assert.ok(def.steps.length >= 1, `${t.key} has steps`);
  }
});

test('installing a template creates a draft that passes the dry-run unchanged', async () => {
  const t = await tenant('f7-install@example.com');
  const contact = await tx((db) => createContact(db, t.scope, { name: 'Dry Run', email: 'dry@example.com' }));
  const installed = await tpl.installTemplate(t.scope, 'new-lead-first-touch');
  const w = await wf.readWorkflow(t.scope, installed.id);
  assert.notEqual(w.status, 'published');
  assert.equal(w.versions.length, 0, 'an installed template is a draft, never published');
  const sim = await wf.simulate(t.scope, { workflow_id: installed.id, contact_id: contact.id });
  assert.ok(sim.trace.length >= 1);
  assert.ok(sim.trace.every((s) => s.outcome !== 'failed'), `dry-run trace: ${JSON.stringify(sim.trace)}`);
  assert.equal(sim.writes, 0);
});

test('a task step with no assignee lands on the default assignee; none set, it stays unassigned', async () => {
  const t = await tenant('f7-assignee@example.com');
  const helper = await member(t, 'f7-helper@example.com');
  const contact = await tx((db) => createContact(db, t.scope, { name: 'Task Target', email: 'target@example.com' }));
  const def = { trigger: { type: 'manual', filters: {} }, steps: [{ id: 't1', type: 'add_task', config: { title: 'Follow up', due_in_days: '0' } }] };
  const run = { id: 1, seq: 0, workspace_id: t.workspaceId, project_id: t.projectId, workflow_id: 5, contact_id: Number(contact.id), company_id: null, record_id: null, context: '{}' };
  // No default: the task is unassigned, exactly as before F7.
  let r = await tx((db) => wf.executeStep(db, t.scope, run, def.steps[0], def));
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  let taskRow = await one('SELECT assignee_id FROM crm_tasks WHERE workspace_id=? ORDER BY id DESC LIMIT 1', [t.workspaceId]);
  assert.equal(taskRow.assignee_id, null);
  // With a default set, the same step lands on that person.
  await asg.setDefaultAssignee(t.scope, helper);
  assert.equal(await asg.getDefaultAssignee(t.scope), helper);
  r = await tx((db) => wf.executeStep(db, t.scope, run, def.steps[0], def));
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  taskRow = await one('SELECT assignee_id FROM crm_tasks WHERE workspace_id=? ORDER BY id DESC LIMIT 1', [t.workspaceId]);
  assert.equal(Number(taskRow.assignee_id), helper);
  // A step that names its own assignee keeps it (the default never overrides a choice).
  const own = { ...def, steps: [{ id: 't1', type: 'add_task', config: { title: 'Mine', due_in_days: '0', assignee_id: String(t.userId) } }] };
  r = await tx((db) => wf.executeStep(db, t.scope, run, own.steps[0], own));
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  taskRow = await one('SELECT assignee_id FROM crm_tasks WHERE workspace_id=? ORDER BY id DESC LIMIT 1', [t.workspaceId]);
  assert.equal(Number(taskRow.assignee_id), t.userId);
});

test('enrollments panel is on by default and the count reads the runs', async () => {
  const t = await tenant('f7-history@example.com');
  assert.equal(hist.contactHistoryOn(), true, 'CRM_WORKFLOW_CONTACT_HISTORY now defaults on');
  const contact = await tx((db) => createContact(db, t.scope, { name: 'Enrolled', email: 'enrolled@example.com' }));
  assert.equal(await hist.countEnrollments(t.scope, contact.id), 0);
  const w = await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft','{}','manual')", [t.workspaceId, t.projectId, 'Any plan']);
  await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status) VALUES (?,?,?,?,?,?,?,?,?)", [t.workspaceId, t.projectId, Number(w.insertId), 1, Number(contact.id), 'test-run-1', 'manual', '{}', 'active']);
  assert.equal(await hist.countEnrollments(t.scope, contact.id), 1);
});
