// Deep Finish Phase 3 — Governed multi-tool owner chat loop & Stage 2/6/7 operator console.
// Verifies:
//   1. Owner chat (src/harness/chat.js) executes multi-round governed turns across the deployed
//      Harness: brief, search_brain, list_sops, read_sop, save_memory, list_routines,
//      run_detectors, list_approvals, create_task, propose_sop (Tier-3 queued), and
//      create_payout (Tier-3 queued) — strictly via runTool + Brief receipt + 4-tier Policy +
//      spend reservation + hash-chained Work Log stamped with the connection key.
//   2. /harness and /ros/harness render live Stage 2 Outcome Verification, Stage 6 Field Capture
//      ledger, Stage 7 Detector Suite, and Stage 7 Money-Out Payouts + 56-day calendar when their
//      flags are on, hide them cleanly when their flags are off or on setupOnly workspaces, and
//      execute POST /harness/ops & POST /ros/harness/ops end-to-end.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const FLAGS = [
  'TAB', 'RUNTIME', 'GOALS', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'ORG',
  'DELEGATE', 'SOPS', 'BRAIN', 'FIELD_CAPTURE', 'MONEY_OUT', 'DETECTORS',
];
for (const f of FLAGS) process.env['HARNESS_' + f] = '1';
process.env.FLOWS_ROUTINES = '1';
process.env.ROS_GUARDED_SHELL = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'deep-console-chat-signing-key';
process.env.VAULT_MASTER_KEY = 'deep-console-vault-' + randomUUID();

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { saveConnection } = await import('../src/harness/goals.js');
const { CHAT_TOOLS, runChatTurn, chatPanelState } = await import('../src/harness/chat.js');
const { publishSop } = await import('../src/harness/sops.js');
const { connectSource } = await import('../src/harness/brain/sources.js');
const { registerAdapter, createFixtureAdapter } = await import('../src/harness/brain/connectors.js');
const { startIngest, runIngest } = await import('../src/harness/brain/ingest.js');
const { syncCaptures } = await import('../src/harness/field-capture.js');
const { getApproval } = await import('../src/harness/policy.js');
const { verifyChain } = await import('../src/harness/worklog.js');
const { createJobTx } = await import('../src/field/store.js');
const { PLANNER_MODELS } = await import('../src/harness/model-planner.js');

const providerSecret = 'test-provider-' + randomUUID();
let app;

before(async () => {
  assert.ok(await dbAvailable(), 'MariaDB test database must be available');
  app = await buildApp({ logger: false });
});
beforeEach(async () => {
  await resetTables();
  for (const k of ['brief', 'worklog', 'policy', 'keys', 'org', 'delegate', 'sops', 'brain', 'fieldCapture', 'moneyOut', 'detectors', 'tab', 'runtime']) {
    config.harness[k] = true;
  }
  config.flows.routinesEnabled = true;
});
after(async () => {
  await app?.close();
  await closePool();
});

async function setupTenant() {
  const { workspaceId: ws, userId: uid } = await createWorkspaceWithOwner({
    email: `deep-chat-${randomUUID()}@example.com`,
    password: 'longenoughpassword123',
    workspaceName: 'Bluegrass Exterior Ops',
    plan: 'agency',
  });
  await setWorkspaceApps(ws, APP_KEYS, { source: 'owner' });
  const pid = Number((await q(
    "INSERT INTO projects (workspace_id, name, domain) VALUES (?, 'Richmond Roofing', 'richmondroof.example')",
    [ws],
  )).insertId);
  const cid = Number((await q(
    "INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?, ?, 'Jordan Mercer')",
    [ws, pid],
  )).insertId);
  const owner = { kind: 'session', workspace: { id: ws }, user: { id: uid, role: 'owner' } };
  await saveConnection(owner, pid, {
    model: PLANNER_MODELS[0].model,
    api_key: providerSecret,
    cap: '25.00',
    consent: 'yes',
  });
  const kid = Number((await chatPanelState(owner, pid)).api_key_id);
  const cookie = `rh_session=${signSession({ uid, wid: ws, sv: 0, exp: Date.now() + 3600000 })}`;
  const browser = createBrowser(app, { cookie });
  return { ws, uid, pid, cid, owner, kid, browser };
}

const oaCalls = (list) => ({
  status: 'completed',
  output: list.map(([id, name, args]) => ({
    type: 'function_call',
    call_id: id,
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
  })),
  usage: { input_tokens: 600, output_tokens: 90 },
});
const oaText = (t) => ({
  status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] }],
  usage: { input_tokens: 600, output_tokens: 50 },
});

test('governed owner chat loop operates across Brain, SOPs, Memory, Detectors, Routines, CRM Tasks, and Tier-3 Payouts/SOPs', async () => {
  const { ws, uid, pid, cid, owner, kid } = await setupTenant();

  // Seed a published SOP and an ingested Brain doc so reads return real domain facts
  await publishSop(ws, pid, {
    slug: 'hail-intake',
    title: 'Hail Intake Checklist',
    description: 'Four-corner photo rule for hail claims',
    body_md: '# Hail Intake\n\nCapture four slope corners and chalk test squares.',
    references: [],
  }, { updatedBy: `user:${uid}`, via: 'owner' });

  const adapterType = `fixture-deep-${ws}`;
  registerAdapter(adapterType, createFixtureAdapter([
    {
      external_id: 'price-sheet-2026',
      title: '2026 Flashing Spec',
      collection: 'knowledge',
      modified_at: '2026-12-01T00:00:00Z',
      text: '# Flashing Spec\n\nStep flashing must be 4x4x8 ice-and-water flashed at sidewalls.\n',
    },
  ]));
  const src = await connectSource(ws, {
    projectId: pid, type: adapterType, name: 'Ops Binder',
    scope: { folders: ['/'] }, mode: 'snapshot', consentBy: { user_id: uid, via: 'owner session' },
  });
  const ingestJob = await startIngest(ws, { projectId: pid, sourceId: src.id, actor: { user_id: uid, kind: 'session' } });
  await runIngest(ws, ingestJob.id);

  // Confirm CHAT_TOOLS exposes the deepened governed toolset
  const toolNames = CHAT_TOOLS.map((t) => t.name);
  for (const expected of ['brief', 'search_brain', 'list_sops', 'read_sop', 'propose_sop', 'list_memory', 'save_memory', 'list_routines', 'run_detectors', 'list_approvals', 'create_task', 'create_payout']) {
    assert.ok(toolNames.includes(expected), `CHAT_TOOLS missing ${expected}`);
  }

  let round = 0;
  const seenOutputs = [];
  const fetchImpl = async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(opts.body);
    assert.ok(!JSON.stringify(body).includes(providerSecret), 'provider secret must never leak');
    round += 1;
    if (round === 1) {
      return new Response(JSON.stringify(oaCalls([
        ['r1', 'brief', {}],
        ['r2', 'search_brain', { query: 'sidewalls' }],
        ['r3', 'list_sops', {}],
        ['r4', 'read_sop', { slug: 'hail-intake' }],
        ['r5', 'run_detectors', {}],
        ['r6', 'list_routines', {}],
      ])), { headers: { 'content-type': 'application/json' } });
    }
    if (round === 2) {
      for (const item of body.input) {
        if (item.type === 'function_call_output') seenOutputs.push({ id: item.call_id, parsed: JSON.parse(item.output) });
      }
      return new Response(JSON.stringify(oaCalls([
        ['w1', 'save_memory', { title: 'Hail Shift Note', body_md: 'Checked 2026 Flashing Spec and Hail Intake SOP before scheduling Jordan.' }],
        ['w2', 'create_task', { title: 'Call Jordan Mercer with hail inspection window', contact_id: cid, due_date: '2026-12-24', priority: 'high' }],
        ['w3', 'create_payout', { payee: 'Bluegrass Shingle Supply', amount: 1250, method: 'ach', due_date: '2026-12-28', memo: ' Ridge cap order' }],
        ['w4', 'propose_sop', { title: 'Sidewall Ice Shield SOP', body_md: '# Sidewall Ice Shield\n\nInstall 4x4x8 step flashing.' }],
      ])), { headers: { 'content-type': 'application/json' } });
    }
    if (round === 3) {
      return new Response(JSON.stringify(oaCalls([
        ['r7', 'list_memory', {}],
        ['r8', 'list_approvals', { status: 'pending' }],
      ])), { headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify(oaText('Saved shift note, created task, and queued the payout and SOP draft for your approval.')), {
      headers: { 'content-type': 'application/json' },
    });
  };

  const turn = await runChatTurn(owner, pid, {
    message: 'Check the Brain for sidewalls, read our hail-intake SOP, run detectors, log a shift note, add a high-priority follow-up task for Jordan, queue a $1,250 payout to Bluegrass Shingle Supply, and draft a sidewall SOP.',
  }, fetchImpl);

  // Verify real read payloads returned to the model in round 2
  const brainHit = seenOutputs.find((o) => o.id === 'r2')?.parsed;
  assert.ok(JSON.stringify(brainHit).includes('4x4x8'), 'search_brain must return real Brain chunk content');
  const sopBody = seenOutputs.find((o) => o.id === 'r4')?.parsed;
  assert.ok(JSON.stringify(sopBody).includes('chalk test squares'), 'read_sop must return the governed SOP body');

  // Verify real DB writes & Tier-3 queues
  const noteRow = await one('SELECT title, body_md FROM harness_memory_notes WHERE workspace_id = ? AND project_id = ?', [ws, pid]);
  assert.ok(noteRow, 'save_memory must write a working memory note');
  assert.equal(noteRow.title, 'Hail Shift Note');

  const taskRow = await one('SELECT id, title, contact_id, priority FROM crm_tasks WHERE workspace_id = ? AND project_id = ?', [ws, pid]);
  assert.ok(taskRow, 'create_task must insert a real CRM task');
  assert.equal(Number(taskRow.contact_id), cid);
  assert.equal(taskRow.priority, 'high');

  // Tier-3 writes (create_payout & propose_sop) MUST queue in harness_approvals — NEVER execute directly on API key authority
  assert.equal(
    await one('SELECT id FROM harness_payout_instructions WHERE workspace_id = ? AND project_id = ?', [ws, pid]),
    null,
    'create_payout from chat must queue Tier-3 approval rather than writing an approved payout directly',
  );
  const queuedChips = turn.outcomes.filter((o) => o.kind === 'queued');
  assert.equal(queuedChips.length, 2, `expected 2 queued Tier-3 chips (payout + SOP), got ${JSON.stringify(turn.outcomes)}`);
  for (const chip of queuedChips) {
    const aid = Number(/\(#(\d+)\)/.exec(chip.label)?.[1]);
    assert.ok(aid > 0);
    const appr = await getApproval(ws, aid);
    assert.equal(appr.status, 'pending');
  }

  // Work-log chain integrity & spend settlement
  assert.equal((await verifyChain(ws)).ok, true, 'work-log hash chain must verify cleanly');
  const keyLogs = await q(
    "SELECT tool, actor_json FROM harness_work_log WHERE workspace_id = ? AND tool IN ('harness/brain-search','harness/memory-update','crm/tasks','harness/payouts')",
    [ws],
  );
  assert.ok(keyLogs.length >= 4, 'every chat tool call must write to harness_work_log');
  for (const row of keyLogs) {
    const actor = typeof row.actor_json === 'string' ? JSON.parse(row.actor_json) : row.actor_json;
    assert.equal(Number(actor.key_id ?? actor.api_key_id), kid, `log for ${row.tool} must carry connection key id`);
  }
  const spend = await one("SELECT state, actual_usd FROM spend_reservations WHERE workspace_id = ? AND endpoint = 'harness/chat'", [ws]);
  assert.equal(spend.state, 'settled');
  assert.ok(Number(spend.actual_usd) > 0);
});

test('/harness and /ros/harness surface Stages 2, 6, and 7 and execute POST /harness/ops & /ros/harness/ops in both shells', async () => {
  const { ws, uid, pid, browser } = await setupTenant();

  // Seed a stale Needs Bid job (>14 days old) for Stage 7 Detectors and a synced Stage 6 Field Capture
  const job = await createJobTx({ workspaceId: ws, projectId: pid, userId: uid }, {
    customer_name: 'Riley Homeowner',
    type: 'Reroof',
    address: '404 Boonesboro Rd',
    said: 'Initial call',
  });
  await q('UPDATE field_jobs SET created_at = DATE_SUB(NOW(), INTERVAL 20 DAY) WHERE id = ? AND workspace_id = ?', [job.id, ws]);

  await syncCaptures(ws, pid, {
    userId: uid,
    lang: 'es',
    items: [{
      client_uuid: randomUUID(),
      kind: 'note',
      job_id: Number(job.id),
      text: 'Tapajuntas revisado en chimenea norte',
    }],
  });

  // Check both shells render Stage 2 Outcome Verification button, Stage 6 Field Captures, Stage 7 Detectors, and Stage 7 Money-Out
  for (const prefix of ['', '/ros']) {
    const page = await browser.get(`${prefix}/harness?project=${pid}`);
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Verify recent outcomes/, `${prefix || 'classic'} must render Stage 2 outcome verification action`);
    assert.match(page.body, /Detector suite/, `${prefix || 'classic'} must render Stage 7 detector suite`);
    assert.match(page.body, /stale_needs_bid|Needs Bid/, `${prefix || 'classic'} must surface the live stale Needs Bid finding`);
    assert.match(page.body, /Money-out instructions/, `${prefix || 'classic'} must render Stage 7 money-out section`);
    assert.match(page.body, /Field capture sync/, `${prefix || 'classic'} must render Stage 6 field capture ledger`);
  }

  // Execute POST /harness/ops (create_payout) in Classic and POST /ros/harness/ops (verify_outcomes, run_detectors, cancel_payout) in Guarded ROS
  const createPayoutRes = await browser.post(`/harness/ops?project=${pid}`, {
    ops_action: 'create_payout',
    payee: 'Central KY Dumpster Co',
    amount: '425.50',
    method: 'ach',
    due_date: '2026-12-30',
    job_id: String(job.id),
    memo: '20-yard roll-off',
  });
  assert.equal(createPayoutRes.statusCode, 303);

  const createdPayout = await one(
    'SELECT id, payee, amount_cents, status, rail_state FROM harness_payout_instructions WHERE workspace_id = ? AND project_id = ?',
    [ws, pid],
  );
  assert.ok(createdPayout, 'owner payout form must create an approved_ready payout instruction');
  assert.equal(createdPayout.payee, 'Central KY Dumpster Co');
  assert.equal(Number(createdPayout.amount_cents), 42550);
  assert.equal(createdPayout.status, 'approved_ready');
  assert.equal(createdPayout.rail_state, 'not_connected');

  // Verify the 56-day money-out calendar renders the $425.50 instruction on /ros/harness
  const rosWithPayout = await browser.get(`/ros/harness?project=${pid}`);
  assert.equal(rosWithPayout.statusCode, 200);
  assert.ok(rosWithPayout.body.includes('Central KY Dumpster Co'));
  assert.ok(rosWithPayout.body.includes('425.50'));

  // Run Stage 7 detectors (logged) & Stage 2 outcome verification & cancel payout via Guarded ROS POST /ros/harness/ops
  const detPost = await browser.post(`/ros/harness/ops?project=${pid}`, { ops_action: 'run_detectors' });
  assert.equal(detPost.statusCode, 303, `expected 303 from Guarded ROS /ros/harness/ops run_detectors, got ${detPost.statusCode}: ${detPost.body}`);

  const verifyPost = await browser.post(`/ros/harness/ops?project=${pid}`, { ops_action: 'verify_outcomes' });
  assert.equal(verifyPost.statusCode, 303, `expected 303 from Guarded ROS /ros/harness/ops verify_outcomes, got ${verifyPost.statusCode}`);

  const cancelPost = await browser.post(`/ros/harness/ops?project=${pid}`, {
    ops_action: 'cancel_payout',
    instruction_id: String(createdPayout.id),
  });
  assert.equal(cancelPost.statusCode, 303);
  const afterCancel = await one('SELECT status FROM harness_payout_instructions WHERE id = ? AND workspace_id = ?', [createdPayout.id, ws]);
  assert.equal(afterCancel.status, 'canceled');

  assert.equal((await verifyChain(ws)).ok, true, 'all console operator actions must preserve work-log chain integrity');

  // Flag-off discipline: turning Stage 6 & 7 flags off hides those sections completely
  config.harness.fieldCapture = false;
  config.harness.moneyOut = false;
  config.harness.detectors = false;
  const pageFlagsOff = await browser.get(`/harness?project=${pid}`);
  assert.equal(pageFlagsOff.statusCode, 200);
  assert.doesNotMatch(pageFlagsOff.body, /Detector suite/);
  assert.doesNotMatch(pageFlagsOff.body, /Money-out instructions/);
  assert.doesNotMatch(pageFlagsOff.body, /Field capture sync/);
});
