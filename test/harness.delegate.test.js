// Harness Wave 5 — Bounded Delegation (HARNESS_DELEGATE, spec §3.7). harness_delegate
// creates a Flows routine run with an explicit scope, a Wave 3 budget envelope (the same
// envelope store the gateway enforces — no second system), an initializer-generated task
// checklist with a definition of done per item, and a progress record the worker updates
// per item. Waits are held by the dispatcher (a jobs-queue wake job), never by the worker
// polling. Runs crossing the workspace policy's evaluator threshold cannot be marked
// complete on the generator's say-so: a separate read-only evaluator run must pass the
// outcome against the actual records first. Completing a non-trivial run files a draft-SOP
// proposal from the worker's own steps into the Wave 3 approval queue.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_w5_delegate
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_DELEGATE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w5';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const D = await import('../src/harness/delegation.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const SOPS = await import('../src/harness/sops.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w5d-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W5D Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w5d-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w5d test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const TASKS = [
  { title: 'Measure the roof', definition_of_done: 'A measurement record exists on the job' },
  { title: 'Price the estimate', definition_of_done: 'The estimate totals match the measurement' },
];
const create = (t, auth, extra = {}) => runTool({ auth, toolkit: 'harness', slug: 'delegate', args: { project: t.projectId, run: true, action: 'create', params: { title: 'Roof bid run', tool_families: ['field', 'books'], tasks: TASKS, ...extra } } });

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('delegate creates a Flows run with a Wave 3 envelope, an initializer checklist, and a work-log entry', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const res = await create(t, auth);
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  const run = res.body.run;
  assert.equal(run.status, 'running');
  assert.equal(run.items.length, 2, 'the initializer expanded the request into a checklist');
  assert.ok(run.items.every((i) => i.definition_of_done), 'every item carries its definition of done');
  assert.ok(run.definition_of_done, 'the run carries an overall definition of done');
  const env = await P.getEnvelope(t.workspaceId, run.envelope_id);
  assert.ok(env, 'the run rides a Wave 3 envelope from the shared store');
  assert.ok(env.label.startsWith('delegate:'), 'the envelope is the delegation envelope');
  const exec = await one('SELECT * FROM va_flow_executions WHERE id = ?', [run.flow_execution_id]);
  assert.ok(exec, 'a Flows execution record exists for the run');
  assert.equal(exec.trigger_source, 'harness_delegate');
  assert.equal(Number(exec.workflow_id), run.flow_workflow_id);
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  assert.ok(entries.some((e) => e.tool === 'harness/delegate'), 'creation is written to the work log');
});

test('progress updates land per item and charge the shared envelope', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const run = (await create(t, auth)).body.run;
  const before = await P.getEnvelope(t.workspaceId, run.envelope_id);
  // Evidence travels as a JSON string: the gateway's arg plumbing (toQuery) drops bare
  // objects — structured params cross as JSON strings or arrays of objects platform-wide.
  const res = await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: run.items[0].id, status: 'done', note: 'Measured 24 SQ', evidence: JSON.stringify({ record: 'measurement:90' }) } } });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  const after = await D.getRun(t.workspaceId, run.id);
  assert.equal(after.items[0].status, 'done');
  assert.equal(after.items[0].note, 'Measured 24 SQ');
  assert.deepEqual(after.items[0].evidence, { record: 'measurement:90' });
  const envAfter = await P.getEnvelope(t.workspaceId, run.envelope_id);
  assert.ok(envAfter.calls_used > before.calls_used, 'progress charges the Wave 3 envelope');
});

test('envelope exhaustion stops the delegated run and logs it', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const run = (await create(t, auth, { max_calls: 2 })).body.run;
  const item = run.items[0];
  const first = await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: item.id, status: 'in_progress' } } });
  assert.equal(first.status, 200);
  const second = await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: item.id, status: 'done', evidence: JSON.stringify({ record: 'measurement:91' }) } } });
  assert.notEqual(second.body.state, 'ok', 'the call past the ceiling does not succeed');
  const stopped = await D.getRun(t.workspaceId, run.id);
  assert.equal(stopped.status, 'stopped', 'exhaustion stops the run');
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  assert.ok(entries.some((e) => /envelope/i.test(e.summary) && /exhaust/i.test(e.summary)), 'the stop is written to the work log');
});

test('a long wait is held by the dispatcher: one wake job, no worker polling, wake restores the run', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const run = (await create(t, auth)).body.run;
  const res = await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'wait', params: { run_id: run.id, seconds: 1800, reason: 'waiting on the homeowner' } } });
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  const waiting = await D.getRun(t.workspaceId, run.id);
  assert.equal(waiting.status, 'waiting');
  assert.ok(waiting.wait_until, 'the run record carries the wake time');
  const job = await one('SELECT * FROM jobs WHERE id = ?', [waiting.wake_job_id]);
  assert.ok(job, 'a wake job exists in the durable queue');
  assert.equal(job.type, 'harness_delegate_wake');
  assert.ok(new Date(job.run_after).getTime() >= Date.now() + 1700 * 1000, 'the dispatcher holds the wait until the wake time');
  const woke = await D.harnessDelegateWakeHandler({ run_id: run.id });
  assert.equal(woke.done, true, 'job handlers always return done:true');
  // The wake only fires at/after its time: force the clock by backdating wait_until.
  await q('UPDATE harness_delegated_runs SET wait_until = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id = ?', [run.id]);
  const queued = {id:job.id,workspace_id:t.workspaceId,payload:{run_id:run.id}};
  for (const altered of [{id:job.id+1},{workspace_id:t.workspaceId+1}]) {
    const skipped=await D.harnessDelegateWakeHandler({...queued,...altered});
    assert.ok(skipped.result.skipped);
    assert.equal((await D.getRun(t.workspaceId,run.id)).status,'waiting');
  }
  const woke2 = await D.harnessDelegateWakeHandler(queued);
  assert.equal(woke2.result.woke,run.id);
  assert.equal(woke2.done, true);
  assert.equal((await D.getRun(t.workspaceId, run.id)).status, 'running', 'the wake restores the run without any worker status call');
});

test('a wait longer than the envelope maximum is refused', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const run = (await create(t, auth, { max_wall_ms: 60000 })).body.run;
  const res = await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'wait', params: { run_id: run.id, seconds: 3600, reason: 'too long' } } });
  assert.notEqual(res.body.state, 'ok');
  assert.equal((await D.getRun(t.workspaceId, run.id)).status, 'running', 'a refused wait changes nothing');
});

test('the evaluator gate: over-threshold runs cannot complete on the generator\u2019s say-so', async () => {
  const t = await tenant();
  await P.savePolicy(t.workspaceId, { evaluator_threshold_usd: 100 }, { userId: t.userId });
  const { auth } = await keyAuth(t);
  const run = (await create(t, auth, { max_cost_usd: 150 })).body.run;
  assert.equal(run.evaluator_required, true, 'an envelope over the evaluator threshold gates the run');
  // Finish both items: the first WITHOUT evidence, the second with.
  await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: run.items[0].id, status: 'done' } } });
  await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: run.items[1].id, status: 'done', evidence: JSON.stringify({ record: 'estimate:58' }) } } });
  const tryComplete = () => runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'complete', params: { run_id: run.id, summary: 'All done, trust me.' } } });
  const blocked = await tryComplete();
  assert.notEqual(blocked.body.state, 'ok', 'the generator\u2019s own summary cannot complete a gated run');
  assert.equal((await D.getRun(t.workspaceId, run.id)).status, 'running');
  // The evaluator checks the actual records: item 1 has no evidence → fail.
  const evalFail = await runTool({ auth, toolkit: 'harness', slug: 'delegate-evaluate', args: { project: t.projectId, run: true, params: { run_id: run.id }, session: 'eval-session-1' } });
  assert.equal(evalFail.status, 200, JSON.stringify(evalFail.body).slice(0, 300));
  assert.equal(evalFail.body.verdict, 'fail');
  assert.equal((await D.getRun(t.workspaceId, run.id)).evaluator_status, 'failed');
  const stillBlocked = await tryComplete();
  assert.notEqual(stillBlocked.body.state, 'ok', 'an evaluator fail blocks completion');
  // Fix the record, re-evaluate → pass, then completion opens.
  await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: run.items[0].id, status: 'done', evidence: JSON.stringify({ record: 'measurement:90' }) } } });
  const evalPass = await runTool({ auth, toolkit: 'harness', slug: 'delegate-evaluate', args: { project: t.projectId, run: true, params: { run_id: run.id }, session: 'eval-session-1' } });
  assert.equal(evalPass.body.verdict, 'pass');
  const done = await tryComplete();
  assert.equal(done.body.state, 'ok', JSON.stringify(done.body).slice(0, 300));
  const finished = await D.getRun(t.workspaceId, run.id);
  assert.equal(finished.status, 'completed');
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  assert.ok(entries.some((e) => e.tool === 'harness/delegate' && /complet/i.test(e.summary)), 'completion is written to the work log');
});

test('the evaluator is read-only: its session cannot move progress, and evaluating mutates no item', async () => {
  const t = await tenant();
  await P.savePolicy(t.workspaceId, { evaluator_threshold_usd: 100 }, { userId: t.userId });
  const { auth } = await keyAuth(t);
  const run = (await create(t, auth, { max_cost_usd: 150 })).body.run;
  await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: run.items[0].id, status: 'done', evidence: JSON.stringify({ record: 'measurement:90' }) } } });
  const itemsBefore = JSON.stringify((await D.getRun(t.workspaceId, run.id)).items);
  await runTool({ auth, toolkit: 'harness', slug: 'delegate-evaluate', args: { project: t.projectId, run: true, params: { run_id: run.id }, session: 'eval-session-9' } });
  const itemsAfter = JSON.stringify((await D.getRun(t.workspaceId, run.id)).items);
  assert.equal(itemsAfter, itemsBefore, 'evaluating changed no checklist item — the evaluator only reads and records a verdict');
  const sneaky = await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', session: 'eval-session-9', params: { run_id: run.id, item_id: run.items[1].id, status: 'done', evidence: JSON.stringify({ record: 'estimate:58' }) } } });
  assert.notEqual(sneaky.body.state, 'ok', 'the evaluator session is refused on the worker path');
  assert.equal((await D.getRun(t.workspaceId, run.id)).items[1].status, 'pending');
});

test('completing a non-trivial run files a draft-SOP proposal from the worker\u2019s own steps', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const run = (await create(t, auth)).body.run;
  for (const item of run.items) {
    await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: item.id, status: 'done', note: `Did: ${item.title}`, evidence: JSON.stringify({ record: `rec:${item.id}` }) } } });
  }
  const done = await runTool({ auth, toolkit: 'harness', slug: 'delegate-progress', args: { project: t.projectId, run: true, action: 'complete', params: { run_id: run.id, summary: 'Bid run finished.' } } });
  assert.equal(done.body.state, 'ok', JSON.stringify(done.body).slice(0, 300));
  const finished = await D.getRun(t.workspaceId, run.id);
  assert.ok(finished.sop_proposal_id, 'completion prompted a draft-SOP proposal');
  const approval = await P.getApproval(t.workspaceId, finished.sop_proposal_id);
  assert.equal(approval.status, 'pending');
  assert.equal(approval.tool, 'harness/sop-propose');
  assert.ok(JSON.stringify(approval.payload).includes('Measure the roof'), 'the draft is compiled from the run\u2019s own steps');
  assert.equal((await SOPS.listSops(t.workspaceId, t.projectId)).length, 0, 'the proposal is not live — it waits for the owner like every durable write');
});

test('one active delegated run per project: a parallel run cannot also mutate the project', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const first = await create(t, auth);
  assert.equal(first.status, 200);
  const second = await create(t, auth);
  assert.notEqual(second.body.state, 'ok', 'a second active run for the same project refuses');
  // A different project in the same workspace is unaffected.
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second Biz', 'second.example']);
  const other = await runTool({ auth, toolkit: 'harness', slug: 'delegate', args: { project: Number(p2.insertId), run: true, action: 'create', params: { title: 'Other run', tasks: TASKS } } });
  assert.equal(other.status, 200);
});

test('workspace isolation: another workspace cannot see or move the run', async () => {
  const a = await tenant();
  const b = await tenant();
  const { auth } = await keyAuth(a);
  const run = (await create(a, auth)).body.run;
  assert.equal(await D.getRun(b.workspaceId, run.id), null);
  const { auth: authB } = await keyAuth(b);
  const foreign = await runTool({ auth: authB, toolkit: 'harness', slug: 'delegate-progress', args: { project: b.projectId, run: true, action: 'progress', params: { run_id: run.id, item_id: run.items[0].id, status: 'done' } } });
  assert.notEqual(foreign.body.state, 'ok');
  assert.equal((await D.getRun(a.workspaceId, run.id)).items[0].status, 'pending', "B's attempt changed nothing in A's run");
});
