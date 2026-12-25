// Harness Take Over / Hand Back Named Run Control (migration 897):
//   - Owner steps into an active delegated run -> pauses AI worker mutations (423 human_takeover_active)
//   - Owner records human step completion with owner_takeover provenance
//   - Owner hands back control with approve_each_action default -> subsequent AI mutations inside
//     the run's envelope escalate to Tier 3 owner approval (even normally auto-allowed Tier 1/2 calls)
//   - Classic (/harness/takeover) and ROS (/ros/harness/takeover) UI and POST routes, tenant-isolated
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['TAB', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'SOPS', 'DELEGATE']) {
  process.env['HARNESS_' + flag] = '1';
}
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-takeover';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { migrate, q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, hashPassword, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { parseScopes } = await import('../src/security.js');
const { runTool } = await import('../src/api/tools.js');
const D = await import('../src/harness/delegation.js');
const TO = await import('../src/harness/takeover.js');

let app;
let seq = 0;
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
const browser = (t) => createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` });

async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: `takeover-${seq}@example.com`, password: 'longenough123', workspaceName: `Takeover Co ${seq}`, plan: 'agency',
  });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Takeover Roofing', `takeover-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

async function makeKeyAuth(t, scopes = ['read', 'run', 'write']) {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'worker-key', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return {
    auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row },
    keyId: k.id,
  };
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

test('only a direct human owner session can take over or hand back a run; API keys and foreign workspaces are refused', async () => {
  const a = await tenant();
  const b = await tenant();
  const { auth: keyAuth, keyId } = await makeKeyAuth(a);
  const ownerAuthA = { kind: 'session', user: a.user, workspace: a.workspace };
  const ownerAuthB = { kind: 'session', user: b.user, workspace: b.workspace };

  const run = await D.createRun(a.workspaceId, {
    projectId: a.projectId,
    title: 'Prepare customer quote',
    toolFamilies: ['crm'],
    tasks: [
      { title: 'Verify measurements', definition_of_done: 'Measurements checked' },
      { title: 'Create follow-up task', definition_of_done: 'CRM task saved' },
    ],
    actor: { kind: 'api-key', api_key_id: keyId, user_id: a.userId },
  });

  // API key cannot take over
  await assert.rejects(() => TO.takeOverRun(keyAuth, a.projectId, run.id, { note: 'key try' }), (e) => e.statusCode === 403);
  // Foreign workspace owner gets 404 absence
  await assert.rejects(() => TO.takeOverRun(ownerAuthB, a.projectId, run.id, { note: 'foreign try' }), (e) => e.statusCode === 404);
  // Non-owner member gets 403
  const mem = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [a.workspaceId, `mem-${Date.now()}@example.com`, hashPassword('longenough123'), 'Member', 'member']);
  const memUser = await one('SELECT * FROM users WHERE id=?', [mem.insertId]);
  await assert.rejects(() => TO.takeOverRun({ kind: 'session', user: memUser, workspace: a.workspace }, a.projectId, run.id), (e) => e.statusCode === 403);

  // Direct owner succeeds
  const taken = await TO.takeOverRun(ownerAuthA, a.projectId, run.id, { note: 'Stepping in to confirm measurements with homeowner' });
  assert.equal(taken.takeover_state, 'human_control');
  assert.equal(taken.status, 'waiting');
  assert.equal(taken.handback_gate, 'approve_each_action');
});

test('takeover blocks AI worker progress/tool writes (423/403), records owner human step, and handback escalates subsequent mutations to Tier 3', async () => {
  const t = await tenant();
  const { auth: keyAuth, keyId } = await makeKeyAuth(t);
  const ownerAuth = { kind: 'session', user: t.user, workspace: t.workspace };

  const run = await D.createRun(t.workspaceId, {
    projectId: t.projectId,
    title: 'Storm damage intake',
    toolFamilies: ['crm', 'harness'],
    tasks: [
      { title: 'Confirm deductible with homeowner', definition_of_done: 'Homeowner confirmed' },
      { title: 'Write working memory note', definition_of_done: 'Note saved' },
    ],
    actor: { kind: 'api-key', api_key_id: keyId, user_id: t.userId },
  });

  // Owner takes over
  await TO.takeOverRun(ownerAuth, t.projectId, run.id, { note: 'Calling homeowner directly' });

  // While owner holds control, AI progress calls return 423 human_takeover_active
  const blockedProgress = await runTool({
    auth: keyAuth, toolkit: 'harness', slug: 'delegate-progress',
    args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, ordinal: 0, status: 'done' } },
  });
  assert.equal(blockedProgress.status, 423);
  assert.equal(blockedProgress.body.code, 'human_takeover_active');

  // And a tool mutation bound to the run's envelope is refused while owner holds control
  const blockedWrite = await runTool({
    auth: { ...keyAuth, delegatedRunId: run.id },
    toolkit: 'harness', slug: 'memory-update',
    args: { project: t.projectId, run: true, envelope_id: run.envelope_id, params: { title: 'Blocked note', body_md: 'Should not write during takeover' } },
  });
  assert.equal(blockedWrite.status, 403);
  assert.equal(blockedWrite.body.error, 'human_takeover_active');

  // Owner records completion of step 0 while holding control
  const afterStep = await TO.completeTakeoverStep(ownerAuth, t.projectId, run.id, {
    ordinal: 0,
    note: 'Confirmed $1,000 deductible on phone with homeowner',
  });
  assert.equal(afterStep.items[0].status, 'done');
  assert.equal(afterStep.items[0].evidence?.source, 'owner_takeover');

  // Owner hands back control with default approve_each_action gate
  const handed = await TO.handBackRun(ownerAuth, t.projectId, run.id, {
    note: 'Proceed with remaining intake steps; ask me before each write',
  });
  assert.equal(handed.takeover_state, 'handed_back');
  assert.equal(handed.status, 'running');
  assert.equal(handed.handback_gate, 'approve_each_action');

  // Now a normally Tier-1 auto-allowed mutation (harness/memory-update) inside this run's envelope
  // is escalated to Tier 3 (202 queued in harness_approvals)!
  const escalated = await runTool({
    auth: { ...keyAuth, delegatedRunId: run.id },
    toolkit: 'harness', slug: 'memory-update',
    args: { project: t.projectId, run: true, envelope_id: run.envelope_id, params: { title: 'Intake summary', body_md: 'Deductible confirmed $1k.' } },
  });
  assert.equal(escalated.status, 202, 'approve_each_action gate must queue normally auto-allowed Tier 1/2 mutations for owner approval');
  assert.equal(escalated.body.state, 'queued');
  assert.ok(escalated.body.approval_id > 0);
});

test('Classic and ROS Harness Tab render Take over, Record human step, and Hand back controls end to end', async () => {
  const t = await tenant();
  const { keyId } = await makeKeyAuth(t);
  const run = await D.createRun(t.workspaceId, {
    projectId: t.projectId,
    title: 'Follow up open estimates',
    toolFamilies: ['crm'],
    tasks: [{ title: 'Check aging estimates', definition_of_done: 'Checked' }],
    actor: { kind: 'api-key', api_key_id: keyId, user_id: t.userId },
  });

  const b = browser(t);
  for (const url of [`/harness?project=${t.projectId}`, `/ros/harness?project=${t.projectId}`]) {
    const page = await b.get(url);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Follow up open estimates/);
    assert.match(page.body, /Take over/);
  }

  // Take over via Classic POST
  const postTake = await b.post(`/harness/takeover?project=${t.projectId}`, {
    takeover_action: 'takeover',
    run_id: String(run.id),
    note: 'Reviewing estimates manually first',
  });
  assert.equal(postTake.statusCode, 303);
  assert.equal((await D.getRun(t.workspaceId, run.id, t.projectId)).takeover_state, 'human_control');

  const rosDuring = await b.get(`/ros/harness?project=${t.projectId}`);
  assert.equal(rosDuring.statusCode, 200);
  assert.match(rosDuring.body, /Human control active/);
  assert.match(rosDuring.body, /Hand back to AI/);

  // Complete human step + hand back via ROS POST
  const postStep = await b.post(`/ros/harness/takeover?project=${t.projectId}`, {
    takeover_action: 'complete_step',
    run_id: String(run.id),
    note: 'Reviewed top 3 aging estimates',
  });
  assert.equal(postStep.statusCode, 303);

  const postHand = await b.post(`/ros/harness/takeover?project=${t.projectId}`, {
    takeover_action: 'handback',
    run_id: String(run.id),
    gate: 'approve_each_action',
    note: 'Finish wrap-up',
  });
  assert.equal(postHand.statusCode, 303);
  const finalRun = await D.getRun(t.workspaceId, run.id, t.projectId);
  assert.equal(finalRun.takeover_state, 'handed_back');
  assert.equal(finalRun.items[0].status, 'done');
});
