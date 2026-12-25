// Harness Stage 1 — the thin loop: owner chat over the goals connection.
// A scripted fake provider drives the loop; every assertion is on state the
// dispatch itself produced (jobs, notes, bids, approvals, work log, spend),
// never on the model's words. Run with its own database:
// TEST_DATABASE_URL=mysql://.../rankhub_test_chat node --test test/harness.chat.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
for (const flag of ['TAB', 'RUNTIME', 'GOALS', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'ORG', 'DELEGATE', 'SOPS']) process.env['HARNESS_' + flag] = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'chat-test-only';
process.env.VAULT_MASTER_KEY = randomUUID();
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { saveConnection } = await import('../src/harness/goals.js');
const { runChatTurn, chatPanelState } = await import('../src/harness/chat.js');
const { getApproval } = await import('../src/harness/policy.js');
const { verifyChain } = await import('../src/harness/worklog.js');
const { checkWorkerAccess } = await import('../src/harness/delegated-worker.js');
const { runTool } = await import('../src/api/tools.js');
const { PLANNER_MODELS } = await import('../src/harness/model-planner.js');
let app;
const key = 'test-provider-' + randomUUID();
const settings = model => ({ model, api_key: key, cap: '10.00', consent: 'yes' });
before(async () => { assert.ok(await dbAvailable()); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function fixture(model = PLANNER_MODELS[0].model) {
  const { workspaceId: ws, userId: uid } = await createWorkspaceWithOwner({ email: 'w' + randomUUID() + '@example.com', password: 'longenough123', workspaceName: 'Contractor', plan: 'agency' });
  await setWorkspaceApps(ws, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  // The dummy-company stand-in for production project 22 (Bluegrass Test Services).
  const pid = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Bluegrass Test Services','bts.example')", [ws])).insertId);
  const cid = Number((await q("INSERT INTO crm_contacts(workspace_id,project_id,name) VALUES (?,?,'Dana Sample')", [ws, pid])).insertId);
  const owner = { kind: 'session', workspace: { id: ws }, user: { id: uid, role: 'owner' } };
  await saveConnection(owner, pid, settings(model));
  const kid = Number((await chatPanelState(owner, pid)).api_key_id);
  assert.ok(kid > 0);
  const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid: ws, sv: 0, exp: Date.now() + 600000 }) });
  return { ws, uid, pid, cid, owner, browser, kid };
}
// Scripted providers. Each script sees (round, parsedRequestBody) and returns
// the provider's raw JSON. The provider key must never appear in a request.
const noKeyLeak = body => assert.ok(!JSON.stringify(body).includes(key), 'provider key leaked into a request');
function openAi(script) {
  let round = 0;
  return async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(opts.body); noKeyLeak(body);
    return new Response(JSON.stringify(script(++round, body)), { headers: { 'content-type': 'application/json' } });
  };
}
const oaCall = (id, name, args) => ({ status: 'completed', output: [{ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args), status: 'completed' }], usage: { input_tokens: 500, output_tokens: 60 } });
const oaCalls = list => ({ status: 'completed', output: list.map(([id, name, args]) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args), status: 'completed' })), usage: { input_tokens: 500, output_tokens: 60 } });
const oaText = t => ({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] }], usage: { input_tokens: 500, output_tokens: 40 } });
const oaJobId = body => {
  const out = body.input.find(i => i.type === 'function_call_output' && i.call_id === 'c2');
  assert.ok(out, 'round must carry the create_job result');
  return JSON.parse(out.output).job_id;
};

test('project-22 scene: brief, create job, note and a $450 draft bid all execute through chat under policy', async () => {
  const { ws, pid, cid, owner, kid } = await fixture();
  const fetchImpl = openAi((round, body) => {
    if (round === 1) return oaCalls([['c1', 'brief', {}], ['c2', 'create_job', { contact_id: cid, address: '5520 Sample Way' }]]);
    if (round === 2) {
      const job_id = oaJobId(body);
      return oaCalls([['c3', 'add_job_note', { job_id, said: 'Inspection moved to Friday 9am.' }], ['c4', 'add_job_bid', { job_id, label: 'Patch', amount: 450 }]]);
    }
    return oaText('Job opened, note added, $450 draft bid added.');
  });
  const out = await runChatTurn(owner, pid, { message: 'Open a job for Dana Sample at 5520 Sample Way, note the inspection, draft a $450 patch option.' }, fetchImpl);
  assert.deepEqual(out.outcomes.map(o => o.kind), ['read', 'done', 'done', 'done']);
  assert.match(out.outcomes[1].label, /Job #\d+ created/);
  const job = await one('SELECT id, contact_id, address FROM field_jobs WHERE workspace_id=? AND project_id=?', [ws, pid]);
  assert.equal(Number(job.contact_id), cid);
  assert.equal(job.address, '5520 Sample Way');
  const note = await one("SELECT said FROM field_log WHERE workspace_id=? AND project_id=? AND job_id=? AND kind='note'", [ws, pid, job.id]);
  assert.equal(note.said, 'Inspection moved to Friday 9am.');
  const bid = await one('SELECT label, amount_cents FROM field_bids WHERE workspace_id=? AND project_id=? AND job_id=?', [ws, pid, job.id]);
  assert.equal(bid.label, 'Patch');
  assert.equal(Number(bid.amount_cents), 45000);
  // Work-log attribution: the field writes are stamped with the connection key.
  const rows = await q("SELECT actor_json FROM harness_work_log WHERE workspace_id=? AND tool IN ('field/board','field/job')", [ws]);
  assert.ok(rows.length >= 3, 'dispatch wrote work-log entries');
  for (const r of rows) {
    const actor = typeof r.actor_json === 'string' ? JSON.parse(r.actor_json) : r.actor_json;
    assert.equal(Number(actor.key_id ?? actor.api_key_id), kid);
  }
  assert.equal((await verifyChain(ws)).ok, true);
  const spend = await one("SELECT state, actual_usd FROM spend_reservations WHERE workspace_id=? AND endpoint='harness/chat'", [ws]);
  assert.equal(spend.state, 'settled');
  assert.ok(Number(spend.actual_usd) > 0);
  assert.equal(out.transcript.at(-1).role, 'assistant');
});
test('a $850 draft bid queues for the owner untouched — approval created, no bid written', async () => {
  const { ws, pid, cid, owner } = await fixture();
  const fetchImpl = openAi((round, body) => {
    if (round === 1) return oaCalls([['c1', 'brief', {}], ['c2', 'create_job', { contact_id: cid, address: '9 Sample Ct' }]]);
    if (round === 2) return oaCall('c3', 'add_job_bid', { job_id: oaJobId(body), label: 'Full replacement', amount: 850 });
    return oaText('That draft is waiting on your approval.');
  });
  const out = await runChatTurn(owner, pid, { message: 'Open the job and draft an $850 replacement option.' }, fetchImpl);
  const queued = out.outcomes.find(o => o.kind === 'queued');
  assert.ok(queued, JSON.stringify(out.outcomes));
  const approvalId = Number(/\(#(\d+)\)/.exec(queued.label)[1]);
  const approval = await getApproval(ws, approvalId);
  assert.equal(approval.status, 'pending');
  assert.equal(await one('SELECT id FROM field_bids WHERE workspace_id=? AND project_id=?', [ws, pid]), null);
});

test('brief-receipt discipline: the connection key cannot write without a fresh receipt (428), and can with one', async () => {
  const { ws, pid, cid, uid, kid } = await fixture();
  const auth = await checkWorkerAccess(ws, { kind: 'api-key', user_id: uid, api_key_id: kid, role_id: null }, []);
  const briefA = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: pid, session: 'chat-test-a' } });
  assert.equal(briefA.status, 200);
  const created = await runTool({ auth, toolkit: 'field', slug: 'board', args: { project: pid, session: 'chat-test-a', params: { contact_id: cid, address: '1 Receipt Rd' }, run: true, action: 'create', brief_receipt: briefA.body.brief_receipt } });
  assert.equal(created.status, 200, JSON.stringify(created.body).slice(0, 300));
  const job = Number(created.body.result.id);
  assert.ok(job > 0);
  const denied = await runTool({ auth, toolkit: 'field', slug: 'job', args: { project: pid, session: 'chat-test-b', params: { job_id: job, label: 'X', amount: 100 }, run: true, action: 'add-bid' } });
  assert.equal(denied.status, 428);
  assert.equal(await one('SELECT id FROM field_bids WHERE workspace_id=? AND project_id=?', [ws, pid]), null);
  const briefB = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: pid, session: 'chat-test-b' } });
  assert.equal(briefB.status, 200);
  assert.ok(briefB.body.brief_receipt);
  const allowed = await runTool({ auth, toolkit: 'field', slug: 'job', args: { project: pid, session: 'chat-test-b', params: { job_id: job, label: 'X', amount: 100 }, run: true, action: 'add-bid', brief_receipt: briefB.body.brief_receipt } });
  assert.equal(allowed.status, 200);
  assert.ok(await one('SELECT id FROM field_bids WHERE workspace_id=? AND project_id=? AND job_id=?', [ws, pid, job]));
});

test('anthropic adapter: a create_job call dispatches and the reply lands', async () => {
  const { ws, pid, cid, owner } = await fixture(PLANNER_MODELS[1].model);
  let round = 0;
  const fetchImpl = async (url, opts) => {
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    const body = JSON.parse(opts.body); noKeyLeak(body);
    round++;
    const payload = round === 1
      ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a1', name: 'create_job', input: { contact_id: cid, address: '77 Anthropic Ave' } }], usage: { input_tokens: 400, output_tokens: 50 } }
      : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Job opened.' }], usage: { input_tokens: 400, output_tokens: 20 } };
    return new Response(JSON.stringify(payload), { headers: { 'content-type': 'application/json' } });
  };
  const out = await runChatTurn(owner, pid, { message: 'Open a job for Dana at 77 Anthropic Ave.' }, fetchImpl);
  assert.deepEqual(out.outcomes.map(o => o.kind), ['done']);
  assert.ok(await one("SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND address='77 Anthropic Ave'", [ws, pid]));
});

test('gemini adapter: create then a $450 bid execute across rounds', async () => {
  const { ws, pid, cid, owner } = await fixture(PLANNER_MODELS[2].model);
  let round = 0;
  const fetchImpl = async (url, opts) => {
    assert.match(url, /:generateContent$/);
    const body = JSON.parse(opts.body); noKeyLeak(body);
    round++;
    let parts;
    if (round === 1) parts = [{ functionCall: { name: 'create_job', args: { contact_id: cid, address: '3 Gemini Way' } } }];
    else if (round === 2) {
      const resp = body.contents.flatMap(c => c.parts || []).find(p => p.functionResponse);
      const job_id = JSON.parse(resp.functionResponse.response.result).job_id;
      parts = [{ functionCall: { name: 'add_job_bid', args: { job_id, label: 'Patch', amount: 450 } } }];
    } else parts = [{ text: 'Done.' }];
    return new Response(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts } }],
      usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 50, totalTokenCount: 450 } }),
      { headers: { 'content-type': 'application/json' } });
  };
  const out = await runChatTurn(owner, pid, { message: 'Open a job for Dana at 3 Gemini Way and draft a $450 patch.' }, fetchImpl);
  assert.deepEqual(out.outcomes.map(o => o.kind), ['done', 'done']);
  const bid = await one('SELECT amount_cents FROM field_bids WHERE workspace_id=? AND project_id=?', [ws, pid]);
  assert.equal(Number(bid.amount_cents), 45000);
});

test('both shells render the chat panel on the shared connection; a bad message is refused before any model call', async () => {
  const { pid, browser, owner } = await fixture();
  for (const prefix of ['', '/ros']) {
    const page = await browser.get(prefix + '/harness?project=' + pid);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Chat with your AI/);
    assert.ok(page.body.includes(`action="${prefix}/harness/chat?project=${pid}"`), prefix + ' chat form action');
    assert.ok(!page.body.includes(key), 'provider key never renders');
  }
  await assert.rejects(runChatTurn(owner, pid, { message: 'password=hunter2 — open a job' }, async () => { throw new Error('must not call'); }), /invalid_message/);
});
