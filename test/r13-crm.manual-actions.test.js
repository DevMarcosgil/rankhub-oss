// test/r13-crm.manual-actions.test.js — r13 CRM track (2026-10-06), GHL #5: the Manual Actions queue.
// A workflow "Manual action" step (call, SMS or email to-do with a script and a due time) creates one queue item for the
// assignee; publish refuses a step without a kind or an assignee, or with an assignee outside the workspace (BUG-029
// rule). The assignee sees it in their queue and marks Done or Skip; someone else cannot; owners and admins see all.
// Nothing is dialled, texted or emailed: no message row and no send job appear. Names are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const wf = await import('../src/crm/workflows.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  return {
    b, userId,
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (tool, payload) => b.post(url(tool), payload),
    must: async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'ma-owner@example.com', password: 'longenough123', workspaceName: 'WS manual' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-manual.example']);
  const owner = client(userId, workspaceId, p.insertId);
  const mk = async (email, name) => { const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, email, hashPassword('longenough123'), name, 'member']); return client(r.insertId, workspaceId, p.insertId); };
  return { workspaceId, projectId: p.insertId, owner, rep: await mk('rita@example.com', 'Rita Rep'), other: await mk('otto@example.com', 'Otto Other'), scope: { workspaceId, projectId: p.insertId, userId } };
}
async function draft(t, name, steps) {
  const w = await t.owner.must('workflows', { action: 'create-workflow', name });
  await t.owner.must('workflows', { action: 'save-json', workflow_id: w.id, revision: (await wf.readWorkflow(t.scope, w.id)).revision, definition: JSON.stringify({ trigger: { type: 'manual' }, steps }) });
  return w;
}

test('GHL #5: publish validation for the Manual action step (kind, assignee, assignee in this workspace)', async () => {
  const t = await setup();
  const w = await draft(t, 'Call new leads', [{ id: 'm1', type: 'manual_action', config: { kind: 'fax', script: 'Hi' } }]);
  let r = await t.owner.act('workflows', { action: 'publish', workflow_id: w.id });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /Step 1 \(Manual Action\): Assign to is empty/);
  assert.match(r.json().error, /Kind must be one of call, sms, email/);
  const outsider = await createWorkspaceWithOwner({ plan: 'pro', email: 'elsewhere@example.com', password: 'longenough123', workspaceName: 'WS other' });
  await t.owner.must('workflows', { action: 'save-json', workflow_id: w.id, revision: (await wf.readWorkflow(t.scope, w.id)).revision, definition: JSON.stringify({ trigger: { type: 'manual' }, steps: [{ id: 'm1', type: 'manual_action', config: { kind: 'call', assignee_id: String(outsider.userId), due_in_minutes: '30' } }] }) });
  r = await t.owner.act('workflows', { action: 'publish', workflow_id: w.id });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /assignee is not a member of this workspace/);
  await t.owner.must('workflows', { action: 'save-json', workflow_id: w.id, revision: (await wf.readWorkflow(t.scope, w.id)).revision, definition: JSON.stringify({ trigger: { type: 'manual' }, steps: [{ id: 'm1', type: 'manual_action', config: { kind: 'call', assignee_id: String(t.rep.userId), due_in_minutes: 'soon' } }] }) });
  r = await t.owner.act('workflows', { action: 'publish', workflow_id: w.id });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /Due in must be a whole number/);
  // The step form offers the new fields.
  assert.deepEqual(wf.STEP_FIELDS.manual_action.map(f => f[0]), ['kind', 'assignee_id', 'script', 'due_in_minutes']);
});

test('GHL #5: the step queues one item for the assignee; Done/Skip by the assignee or an owner; nothing is sent', async () => {
  const t = await setup();
  const c = await t.owner.must('contacts', { action: 'create', name: 'Mara Lead', email: 'mara@example.com', phone: '859-555-0142' });
  const w = await draft(t, 'Call new leads', [
    { id: 'm1', type: 'manual_action', config: { kind: 'call', assignee_id: String(t.rep.userId), script: 'Hi {{contact.first_name}}, this is Rita about your roof.', due_in_minutes: '60' } },
    { id: 'm2', type: 'manual_action', config: { kind: 'email', assignee_id: String(t.other.userId), script: 'Send the brochure' } },
  ]);
  await t.owner.must('workflows', { action: 'publish', workflow_id: w.id });
  // "Test workflow" (dry run) changes nothing.
  const dry = await t.owner.act('workflows', { action: 'test', workflow_id: w.id, contact_id: c.id });
  assert.ok([200, 400].includes(dry.statusCode));
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_manual_actions')).n, 0, 'a dry run queues nothing');
  await t.owner.must('workflows', { action: 'enroll', workflow_id: w.id, contact_ids: String(c.id) });
  const run = await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=?', [w.id, c.id]);
  await wf.advance(run.id);
  const items = await q('SELECT * FROM crm_manual_actions WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'call'); assert.equal(items[0].assignee_id, t.rep.userId); assert.equal(items[0].contact_id, c.id);
  assert.equal(items[0].script, 'Hi Mara, this is Rita about your roof.', 'merge fields filled');
  assert.ok(new Date(items[0].due_at).getTime() - Date.now() > 50 * 60000, 'due about an hour out');
  assert.equal(items[0].workflow_id, w.id);
  assert.equal(await one("SELECT id FROM crm_tasks WHERE contact_id=?", [c.id]), null, 'no plain task any more: it is a queue item');
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_messages")).n, 0, 'no message drafted or sent');
  assert.equal((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_email_send'")).n, 0);
  // Queues: each person sees their own; the owner can see everyone's.
  const mine = await t.rep.read('manual-actions');
  assert.deepEqual(mine.extra.items.map(i => i.id), [items[0].id]);
  assert.equal(mine.extra.items[0].phone, '859-555-0142');
  assert.equal(mine.extra.manager, false);
  assert.deepEqual((await t.rep.read('manual-actions', '&who=all')).extra.items.map(i => i.id), [items[0].id], 'a member cannot widen the queue');
  assert.deepEqual((await t.owner.read('manual-actions', '&who=all')).extra.items.map(i => i.id).sort(), items.map(i => i.id).sort());
  const page = await t.rep.b.get(`/crm/manual-actions?project=${t.projectId}`);
  assert.match(page.body, /data-manual-queue/);
  assert.match(page.body, /Hi Mara, this is Rita about your roof\./);
  assert.ok(!/href="tel:|href="sms:|href="mailto:/.test(page.body), 'no dial, text or mail links: done by hand outside RankHub');
  // Someone else cannot close Rita's item; Rita can; twice is a 409; Otto skips his own; the owner can close any.
  assert.equal((await t.other.act('manual-actions', { action: 'done', action_id: items[0].id })).statusCode, 403);
  assert.deepEqual(await t.rep.must('manual-actions', { action: 'done', action_id: items[0].id, note: 'Left a voicemail' }), { id: items[0].id, status: 'done' });
  assert.equal((await t.rep.act('manual-actions', { action: 'skip', action_id: items[0].id })).statusCode, 409);
  assert.deepEqual(await t.other.must('manual-actions', { action: 'skip', action_id: items[1].id }), { id: items[1].id, status: 'skipped' });
  const done = await one('SELECT status, done_by, outcome_note FROM crm_manual_actions WHERE id=?', [items[0].id]);
  assert.deepEqual({ ...done }, { status: 'done', done_by: t.rep.userId, outcome_note: 'Left a voicemail' });
  assert.deepEqual((await t.rep.read('manual-actions', '&status=done')).extra.items.map(i => i.id), [items[0].id]);
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='manual_action.done' AND entity_id=?", [items[0].id]));
  // Another workspace cannot close it.
  const outsider = await createWorkspaceWithOwner({ plan: 'pro', email: 'out2@example.com', password: 'longenough123', workspaceName: 'WS out2' });
  const op = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [outsider.workspaceId, 'X', 'out2.example']);
  const o = client(outsider.userId, outsider.workspaceId, op.insertId);
  await q("UPDATE crm_manual_actions SET status='open' WHERE id=?", [items[1].id]);
  assert.equal((await o.act('manual-actions', { action: 'done', action_id: items[1].id })).statusCode, 404);
});
