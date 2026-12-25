// Harness Routines Inbox, Routine Preflight Validation, Reply-to-Task conversion,
// scheduled worker scan handler, and Classic + ROS Harness Tab surfaces.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['TAB', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'SOPS', 'SEATS']) {
  process.env['HARNESS_' + flag] = '1';
}
process.env.FLOWS_ROUTINES = '1';
process.env.RANKHUB_FLOWS = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-routines-inbox';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { migrate, q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { runTool } = await import('../src/api/tools.js');
const { visibleTools, toRestCall } = await import('../src/api/mcp-tools.js');
const { stdioFlagOn } = await import('../bin/rankhub-mcp.js');
const RI = await import('../src/harness/routines-inbox.js');

let app;
let seq = 0;
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
const browser = (t) => createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` });

async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: `rinbox-${seq}@example.com`, password: 'longenough123', workspaceName: `RInbox Co ${seq}`, plan: 'agency',
  });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Inbox Roofing', `rinbox-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(async () => {
  assert.ok(ok, 'test database must be available');
  await migrate();
  app = await buildApp({ logger: false });
});
after(async () => {
  if (app) await app.close();
  await closePool();
});
beforeEach(async () => { await resetTables(); });

test('MCP harness_routines follows FLOWS_ROUTINES flag and maps to /api/v1/tools/harness/routines', () => {
  assert.equal(stdioFlagOn('routinesEnabled'), true);
  assert.equal(visibleTools(() => false).some((t) => t.name === 'harness_routines'), false);
  assert.equal(visibleTools((k) => k === 'routinesEnabled').some((t) => t.name === 'harness_routines'), true);
  const rest = toRestCall('harness_routines', { project: 9, action: 'scan', routine_key: 'board-cleanup-sweep', run: true });
  assert.equal(rest.path, '/api/v1/tools/harness/routines');
  assert.equal(rest.body.routine_key, 'board-cleanup-sweep');
  assert.equal(rest.body.run, true);
});

test('preflightAllRoutines validates workspace app entitlements and flow installation readiness without mutating records', async () => {
  const t = await tenant();
  const report = await RI.preflightAllRoutines(t.workspaceId, t.projectId);
  assert.ok(report.routines.length >= 11, 'validates all 11 Flows routines (+ shift review when HARNESS_SOPS=1)');
  const r09 = report.routines.find((r) => r.key === 'speed-to-lead-first-text');
  assert.ok(r09);
  assert.equal(r09.installed, false);
  const cleanup = report.routines.find((r) => r.key === 'board-cleanup-sweep');
  assert.equal(cleanup.ready, true);

  // Canceling field app marks field-dependent routines blocked
  await setWorkspaceApps(t.workspaceId, ['field'], { status: 'canceled' });
  const restricted = await RI.preflightRoutine(t.workspaceId, t.projectId, 'photo-completeness-check');
  assert.equal(restricted.ready, false);
  assert.equal(restricted.status, 'blocked');
});

test('scan -> unread inbox -> acknowledge -> reply-to-task creates a scoped CRM task, links finding, and isolates tenants', async () => {
  const a = await tenant();
  const b = await tenant();

  const cRes = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?,?,?,?)',
    [a.workspaceId, a.projectId, 'Sarah Homeowner', '859-555-0144']);
  const contactId = Number(cRes.insertId);
  const jRes = await q(
    "INSERT INTO field_jobs (workspace_id, project_id, contact_id, job_code, status, address, created_at) VALUES (?,?,?,?,'Needs Bid','400 Main St', DATE_SUB(NOW(), INTERVAL 25 DAY))",
    [a.workspaceId, a.projectId, contactId, 'JB-400']
  );
  const jobId = Number(jRes.insertId);

  const sweep = await RI.runProjectRoutineSweep(a.workspaceId, a.projectId, {
    routineKey: 'board-cleanup-sweep',
    actor: { kind: 'session', user_id: a.userId },
  });
  assert.equal(sweep.ran, 1);
  assert.ok(sweep.recorded >= 1);

  const inbox = await RI.listRoutinesInbox(a.workspaceId, a.projectId);
  assert.ok(inbox.counts.unread >= 1);
  const aging = inbox.findings.find((f) => f.check_key === 'needs_bid_aging');
  assert.ok(aging, 'aging Needs Bid job surfaced in Routines Inbox');

  // Foreign workspace cannot see, ack, or convert workspace A's finding
  assert.equal((await RI.listRoutinesInbox(b.workspaceId, b.projectId)).counts.total, 0);
  await assert.rejects(() => RI.ackFinding(b.workspaceId, b.projectId, aging.id, { userId: b.userId }), (e) => e.code === 'not_found');
  await assert.rejects(() => RI.replyFindingToTask(b.workspaceId, b.projectId, aging.id, { replyText: 'Steal', userId: b.userId }), (e) => e.code === 'not_found');

  // Acknowledge reduces unread count
  const acked = await RI.ackFinding(a.workspaceId, a.projectId, aging.id, { userId: a.userId, status: 'acked' });
  assert.equal(acked.status, 'acked');
  assert.equal(acked.acked_by_user_id, a.userId);
  const afterAck = await RI.listRoutinesInbox(a.workspaceId, a.projectId);
  assert.equal(afterAck.counts.unread, inbox.counts.unread - 1);

  // Reply converts finding into a real crm_tasks row scoped to (workspace_id, project_id) and linked to contact_id + job_id
  const converted = await RI.replyFindingToTask(a.workspaceId, a.projectId, aging.id, {
    replyText: 'Call Sarah today and send the roof repair quote',
    dueDate: '2026-12-22',
    priority: 'high',
    userId: a.userId,
    markStatus: 'done',
  });
  assert.equal(converted.finding.status, 'done');
  assert.ok(converted.task.id > 0);
  assert.equal(converted.finding.task_id, converted.task.id);

  const taskRow = await one('SELECT * FROM crm_tasks WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [converted.task.id, a.workspaceId, a.projectId]);
  assert.ok(taskRow);
  assert.equal(Number(taskRow.contact_id), contactId);
  assert.equal(Number(taskRow.job_id), jobId);
  assert.equal(taskRow.priority, 'high');
  assert.match(taskRow.title, /Call Sarah today/);
  assert.match(taskRow.description, /JB-400/);
});

test('harness/routines tool and Classic + ROS Harness Tab render unread badge, sweep, ack, and reply-to-task end to end', async () => {
  const t = await tenant();
  const auth = { kind: 'session', user: t.user, workspace: t.workspace };
  await q(
    "INSERT INTO field_jobs (workspace_id, project_id, job_code, status, address, created_at) VALUES (?,?,'JB-901','Needs Bid','901 Oak Ave', DATE_SUB(NOW(), INTERVAL 20 DAY))",
    [t.workspaceId, t.projectId]
  );

  // Run scan via harness/routines tool
  const scanRes = await runTool({
    auth, toolkit: 'harness', slug: 'routines',
    args: { project: t.projectId, run: true, action: 'scan', params: { routine_key: 'board-cleanup-sweep' } },
  });
  assert.equal(scanRes.status, 200);
  assert.ok(scanRes.body.recorded >= 1);

  const b = browser(t);
  for (const url of [`/harness?project=${t.projectId}`, `/ros/harness?project=${t.projectId}`]) {
    const page = await b.get(url);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Routines inbox/i);
    assert.match(page.body, /JB-901/);
    assert.match(page.body, /Unread routines/i);
  }

  const inbox = await RI.listRoutinesInbox(t.workspaceId, t.projectId);
  const finding = inbox.findings[0];

  // Reply -> create task from ROS Harness Tab POST route
  const postRos = await b.post(`/ros/harness/routines?project=${t.projectId}`, {
    routine_action: 'reply_task',
    finding_id: String(finding.id),
    reply_text: 'Inspect 901 Oak Ave and send estimate',
    due_date: '2026-12-23',
  });
  assert.equal(postRos.statusCode, 303);

  const updated = (await RI.listRoutinesInbox(t.workspaceId, t.projectId)).findings.find((f) => f.id === finding.id);
  assert.ok(updated.task_id > 0);
  assert.equal(updated.status, 'done');

  // Scheduled worker job handler executes cleanly and always returns done:true
  await RI.ensureRoutineScanJobs();
  const jobRows = await q("SELECT * FROM jobs WHERE type = 'flows_routine_scan' ORDER BY id DESC LIMIT 1");
  assert.equal(jobRows.length, 1);
  const jobOut = await RI.flowsRoutineScanHandler(jobRows[0]);
  assert.equal(jobOut.done, true);
  assert.ok(jobOut.result.projects >= 1);
});
