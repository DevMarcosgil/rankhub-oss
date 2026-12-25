// Harness Wave 5 — Bounded Delegation (spec §3.7): handing a sub a bounded job with a
// budget, and a foreman who checks the work before it's called done.
//
// harness_delegate creates a Flows routine run: the run is recorded in the Flows run
// store (a per-project system workflow + an execution record, via the same flow store
// the dispatcher in src/flows/dispatcher.js runs on), carries an explicit scope
// (project, tool families) and a Wave 3 budget envelope from src/harness/policy.js —
// the SAME envelope store the gateway enforces; there is no second envelope system.
//
// The initializer/worker discipline (§3.7, Appendix A #22): an initializer step expands
// the request into a task checklist with a definition of done per item and a progress
// record — all harness records, never left in a model's window. The worker takes one
// item at a time and updates the progress record. A long wait is held by the
// dispatcher: the run records wait_until and a durable jobs-queue wake job
// (harness_delegate_wake) restores it — the worker never burns turns polling.
//
// Generator/evaluator split (§3.7, Appendix A #17/#23): a run whose envelope crosses
// the workspace policy's evaluator threshold cannot be marked complete on the
// generator's summary. A separate evaluator run — read-only: it reads the run, its
// items and the work log, and records a verdict; its session is refused on the worker
// path — must pass the outcome against the actual records first.
//
// One active delegated run per project: business work is sequential and write-heavy
// (Appendix A #24), so a second mutating run for the same project refuses until the
// first finishes. Completing a non-trivial run prompts a draft-SOP proposal from the
// worker's own steps, filed to the Wave 3 approval queue (§3.5 trigger discipline).
import crypto from 'node:crypto';
import { normalizeOperations } from './managed-run.js';
import { assertHarnessActive } from './controls.js';
registerJob('harness_delegate_step', async (job, context) => (await import('./delegated-worker.js')).managedWorker(job, context));
import { q, one, getPool, withAdvisoryLock } from '../db.js';
import { config } from '../config.js';
import { getPolicy, ensureEnvelope, getEnvelope, chargeEnvelope, envelopeExhaustion } from './policy.js';
import { canonical, writeEntry as writeWorkLogEntry, worklogEnabled } from './worklog.js';
import { registerJob, enqueue } from '../jobs.js';
import { createFlowStore } from '../flows/flow-store.js';
import { proposeSop } from './sops.js';
import { slugify } from './sops.js';

export const delegateEnabled = () => !!config.harness?.delegate;
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const VERIFIED = { verified: ['delegation record in harness_delegated_runs (this wave)'], not_checked: ['business outcome of the delegated work itself — the evaluator gate covers gated runs'] };

async function logRun(workspaceId, projectId, run, state, summary, actor = {}) {
  if (!worklogEnabled()) return;
  await writeWorkLogEntry({
    workspaceId, projectId, tool: 'harness/delegate',
    actor: { user_id: actor.user_id ?? null, api_key_id: actor.api_key_id ?? null, kind: actor.kind || null },
    request: { run_id: run.id }, response: { state, run_id: run.id },
    approver: { kind: 'auto' }, resultState: { state, run_id: run.id }, state, summary,
    roleId: actor.role_id || null, sessionLabel: actor.session_label || null, verified: VERIFIED,
  }).catch(() => {});
}

// ---------------------------------------------------------------- the initializer
// The initializer step (§3.7): expands the request into a checklist where every item
// carries its own definition of done. Caller-supplied tasks are normalised; a bare
// request becomes the work item plus a closing verification item — the run's evidence
// habit is built in from the start, not bolted on.
export function buildChecklist({ request = '', tasks = null, definitionOfDone = null } = {}) {
  const raw = typeof tasks === 'string' ? parseJson(tasks) : tasks;
  if (tasks != null && (!Array.isArray(raw) || !raw.length || raw.length > 100)) throw err('invalid_checklist', 'Provide a nonempty checklist with at most 100 tasks.');
  if (Array.isArray(raw) && raw.some(t => typeof t === 'string' ? !t.trim() : !String(t?.title || t?.name || '').trim())) throw err('invalid_checklist','Every checklist item needs a title.');
  let items = [];
  if (Array.isArray(raw)) {
    items = raw.map(t => typeof t === 'string' ? {title:t} : t).map((t) => ({
      title: String(t.title || t.name).slice(0, 300),
      definition_of_done: String(t.definition_of_done || t.done_when || 'The outcome is verifiably in place in the records').slice(0, 2000),
    }));
  }
  if (!items.length) {
    const title = String(request || 'Delegated task').split('\n')[0].slice(0, 300) || 'Delegated task';
    items = [
      { title, definition_of_done: 'The requested outcome is verifiably in place in the records' },
      { title: 'Verify the outcome in the environment', definition_of_done: 'The records/artifacts the run produced are checked, not just reported' },
    ];
  }
  return {
    items,
    definition_of_done: definitionOfDone ? String(definitionOfDone).slice(0, 4000)
      : items.map((i, n) => `${n + 1}. ${i.title} — done when: ${i.definition_of_done}`).join('\n'),
    nontrivial: items.length >= 2,
  };
}

// ---------------------------------------------------------------- Flows run record
// The run's Flows face: a per-project system workflow ("Harness Delegated Runs") in
// the shared flow store, with an execution record at creation and a closing record at
// completion — the same store the Flows dispatcher reads and the Flows UI lists.
const SYSTEM_WORKFLOW_NAME = 'Harness Delegated Runs';
async function recordFlowRun(workspaceId, projectId, actor, { phase, runId, title, status, summary = {} }) {
  try {
    const store = createFlowStore({ pool: getPool() });
    const scope = { workspaceId: Number(workspaceId), projectId: Number(projectId), userId: actor?.user_id ?? null };
    const workflows = await store.listWorkflows(scope);
    let wf = workflows.find((w) => w.name === SYSTEM_WORKFLOW_NAME);
    if (!wf) {
      const created = await store.createWorkflow(scope, {
        name: SYSTEM_WORKFLOW_NAME, slug: 'harness-delegated-runs',
        description: 'System workflow: bounded delegated runs created by harness_delegate (Harness Wave 5). The worker is the connected AI executing typed tools under the run envelope; this workflow is the run\u2019s Flows record.',
        trigger_kind: 'manual', status: 'active',
        graph: { nodes: [{ id: 'start', type: 'trigger.manual', name: 'Delegated run', position: [120, 120], parameters: {} }], connections: {} },
      });
      wf = created.workflow;
    }
    const exec = await store.recordExecution(scope, {
      workflow_id: wf.id, workflow_version: Number(wf.version_num || 1),
      trigger_source: 'harness_delegate', status, mode: 'live',
      input: { delegation_run_id: runId, phase, title },
      summary: { delegation_run_id: runId, phase, ...summary },
    });
    return { workflowId: Number(wf.id), executionId: Number(exec.id) };
  } catch {
    return { workflowId: null, executionId: null }; // the harness record is the system of record; a Flows-store hiccup never blocks delegation
  }
}

// ---------------------------------------------------------------- run records
const runOut = (r, items = []) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id), project_id: Number(r.project_id),
  title: r.title, request: r.request || null, tool_families: parseJson(r.tool_families_json) || [],
  envelope_id: r.envelope_id == null ? null : Number(r.envelope_id),
  flow_workflow_id: r.flow_workflow_id == null ? null : Number(r.flow_workflow_id),
  flow_execution_id: r.flow_execution_id == null ? null : Number(r.flow_execution_id),
  managed: Array.isArray(parseJson(r.actor_json)?.operations),
  status: r.status, evaluator_required: !!Number(r.evaluator_required),
  evaluator_status: r.evaluator_status || null, evaluator: parseJson(r.evaluator_json),
  evaluator_session_label: r.evaluator_session_label || null,
  definition_of_done: r.definition_of_done || null,
  wait_until: r.wait_until || null, wait_reason: r.wait_reason || null,
  wake_job_id: r.wake_job_id == null ? null : Number(r.wake_job_id),
  session_label: r.session_label || null, nontrivial: !!Number(r.nontrivial),
  sop_proposal_id: r.sop_proposal_id == null ? null : Number(r.sop_proposal_id),
  takeover_state: r.takeover_state || null,
  takeover_by_user_id: r.takeover_by_user_id == null ? null : Number(r.takeover_by_user_id),
  takeover_at: r.takeover_at || null,
  takeover_note: r.takeover_note || null,
  handback_gate: r.handback_gate || null,
  result: parseJson(r.result_json), started_at: r.started_at, completed_at: r.completed_at || null,
  created_at: r.created_at, updated_at: r.updated_at,
  items: items.map((i) => ({
    id: Number(i.id), ordinal: Number(i.ordinal), title: i.title,
    definition_of_done: i.definition_of_done || null, status: i.status,
    note: i.note || null, evidence: parseJson(i.evidence_json),
  })),
} : null);

export async function getRun(workspaceId, runId, projectId = null, actor = null, managed = false) {
  if (!runId || (config.harness.runtime && !projectId)) return null;
  const args = [Number(workspaceId), Number(runId)];
  if (projectId != null) args.push(Number(projectId));
  const row = await one('SELECT * FROM harness_delegated_runs WHERE workspace_id=? AND id=?' + (projectId == null ? '' : ' AND project_id=?'), args);
  if (!row) return null;
  const original = parseJson(row.actor_json) || {};
  if (actor && !managed) {
    if (String(actor.api_key_id ?? '') !== String(original.api_key_id ?? '') || String(actor.user_id ?? '') !== String(original.user_id ?? '') || (actor.role_id || null) !== (original.role_id || null)) return null;
    if (original.operations) throw err('managed_run','Only the durable worker can update a managed run.');
    if (config.harness.runtime) await assertHarnessActive({workspaceId,projectId,runId,tool:'harness/delegate',roleId:actor.role_id,apiKeyId:actor.api_key_id,startedAt:row.created_at});
  }
  const items = await q('SELECT * FROM harness_delegated_items WHERE workspace_id=? AND project_id=? AND run_id=? ORDER BY ordinal,id', [Number(workspaceId),Number(row.project_id),Number(runId)]);
  return runOut(row, items);
}

export async function listRuns(workspaceId, { projectId = null, status = null, limit = 50 } = {}) {
  if (config.harness.runtime && !projectId) throw err('project_required','Project is required');
  const args = [Number(workspaceId)]; let where = 'workspace_id = ?';
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  if (status) { where += ' AND status = ?'; args.push(String(status)); }
  const rows = await q(`SELECT * FROM harness_delegated_runs WHERE ${where} ORDER BY id DESC LIMIT ?`, [...args, Math.min(200, Math.max(1, Number(limit) || 50))]);
  const out = [];
  for (const r of rows) out.push(await getRun(workspaceId, r.id, r.project_id));
  return out;
}

const err = (code, message) => Object.assign(new Error(message), { code });

function assertNotEvaluator(run, actor = {}) {
  if (run.evaluator_session_label && actor.session_label && String(actor.session_label) === String(run.evaluator_session_label)) {
    throw err('evaluator_read_only', 'the evaluator session is read-only on this run: it records verdicts, it does not move the work');
  }
}

function assertNotHumanTakeover(run) {
  if (run.takeover_state === 'human_control') {
    throw Object.assign(err('human_takeover_active', 'Human owner takeover is active on this run; AI worker mutations are paused until hand-back.'), { statusCode: 423 });
  }
}

// Charge one call to the run's Wave 3 envelope, checking the ceiling first. Exhaustion
// stops the run (status + work-log entry) and refuses the call — the envelope never
// raises its own ceiling (§3.3/§3.7).
async function chargeOrStop(workspaceId, run, actor) {
  if (!run.envelope_id) return;
  const env = await getEnvelope(workspaceId, run.envelope_id);
  if (!env || Number(env.project_id) !== run.project_id) throw err('envelope_missing','Missing run envelope');
  const exhausted = envelopeExhaustion(env);
  if (exhausted) {
    await q("UPDATE harness_delegated_runs SET status = 'stopped', result_json = ? WHERE id = ? AND workspace_id = ? AND project_id = ? AND status IN ('running','waiting')",
      [JSON.stringify({ stopped_reason: `run envelope exhausted: ${exhausted}` }), run.id, Number(workspaceId), run.project_id]);
    await logRun(workspaceId, run.project_id, run, 'refused', `Delegated run #${run.id} stopped: run envelope exhausted (${exhausted})`, actor);
    throw err('envelope_exhausted', `run envelope exhausted: ${exhausted}`);
  }
  await chargeEnvelope(env, { calls: 1 });
}

// ---------------------------------------------------------------- create
// Request ids identify a submission, not a worker attempt. They remain valid
// after completion, so a client recovering from a lost response cannot create
// a second job. Store only the scoped fingerprint in the run record.
export async function createRun(workspaceId, input = {}) {
  if (!config.harness.runtime || input.requestId == null) return createNewRun(workspaceId,input);
  const {actor, requestId, projectId, ...plan} = input;
  if (!actor?.api_key_id || typeof requestId !== 'string' || !/^[A-Za-z0-9._-]{8,100}$/.test(requestId)) {
    throw err('bad_request_id','Use a stable request_id of 8–100 letters, digits, dots, underscores or hyphens.');
  }
  const hash = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
  const fingerprint = hash([Number(workspaceId),Number(projectId),actor.api_key_id,actor.user_id,requestId]);
  const digest = hash(plan);
  const lock = await withAdvisoryLock('submit:'+fingerprint.slice(0,48),async () => {
    const prior = await one(`SELECT id, actor_json FROM harness_delegated_runs
      WHERE workspace_id=? AND project_id=? AND JSON_UNQUOTE(JSON_EXTRACT(actor_json,'$.submission'))=? LIMIT 1`,
      [workspaceId,projectId,fingerprint]);
    if (prior) {
      if (parseJson(prior.actor_json)?.plan_digest !== digest) throw err('request_id_conflict','Request id is bound to a different plan.');
      return {...await getRun(workspaceId,prior.id,projectId),replayed:true};
    }
    return createNewRun(workspaceId,{...input,actor:{...actor,submission:fingerprint,plan_digest:digest}});
  },{waitSeconds:1});
  if (!lock.acquired) throw err('submission_busy','Submission is in progress. Retry with the same request id.');
  return lock.value;
}

async function createNewRun(workspaceId, {
  projectId, title = '', request = '', toolFamilies = [], tasks = null, definitionOfDone = null,
  caps = {}, actor = {}, sessionLabel = null,
} = {}) {
  const ws = Number(workspaceId);
  const pid = Number(projectId);
  if (!pid) throw err('project_required', 'a delegated run needs a project scope');
  if (!Array.isArray(toolFamilies) || toolFamilies.length > 20 || toolFamilies.some(f => typeof f !== 'string')) throw err('invalid_scope','Provide a list of at most 20 tool families.');
  const operations = normalizeOperations(typeof tasks === 'string' ? parseJson(tasks) : tasks, toolFamilies);
  if (operations) await (await import('./delegated-worker.js')).checkWorkerAccess(ws, actor, operations);
  const active = await one("SELECT id FROM harness_delegated_runs WHERE workspace_id = ? AND project_id = ? AND status IN ('running','waiting','evaluating') ORDER BY id LIMIT 1", [ws, pid]);
  if (active) throw err('project_run_active', `delegated run #${active.id} is already active on this project; business work is sequential — finish or stop it before delegating more`);

  const { record } = await getPolicy(ws);
  const defaults = { ...(record.envelope_defaults || {}) };
  for (const k of ['max_calls', 'max_wall_ms', 'max_tokens', 'max_cost_usd']) {
    if (caps[k] != null && Number(caps[k]) > 0) {
      // A caller may tighten the workspace defaults, never loosen them.
      defaults[k] = defaults[k] != null ? Math.min(Number(defaults[k]), Number(caps[k])) : Number(caps[k]);
    }
  }
  const label = `delegate:${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const envelope = await ensureEnvelope(ws, { projectId: pid, label, roleId: actor.role_id || null, defaults });
  const threshold = record.evaluator_threshold_usd;
  const envelopeCost = envelope.max_cost_usd != null ? Number(envelope.max_cost_usd) : (caps.est_cost_usd != null ? Number(caps.est_cost_usd) : null);
  const evaluatorRequired = threshold != null && envelopeCost != null && envelopeCost >= Number(threshold);

  const checklist = buildChecklist({ request: request || title, tasks, definitionOfDone });
  const runTitle = String(title || request || 'Delegated run').split('\n')[0].slice(0, 300);
  let runId;
  // Lock the project, recheck exclusivity and create the checklist, budget debit
  // and queue entry in a single commit. A crash cannot strand half a plan.
  const conn = await getPool().getConnection();
  const sql = async (statement, params) => (await conn.query(statement, params))[0];
  try {
    await conn.beginTransaction();
    if (!(await sql('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',[ws,pid])).length) throw err('not_found','Unknown project');
    if ((await sql("SELECT id FROM harness_delegated_runs WHERE workspace_id=? AND project_id=? AND status IN ('running','waiting','evaluating') LIMIT 1 FOR UPDATE",[ws,pid])).length) throw err('project_run_active','A run already owns this project.');
    const r = await sql(`INSERT INTO harness_delegated_runs (workspace_id, project_id, title, request, tool_families_json, envelope_id, status, evaluator_required, definition_of_done, session_label, actor_json, nontrivial)
      VALUES (?,?,?,?,?,?, 'running', ?, ?, ?, ?, ?)`,
      [ws, pid, runTitle, request ? String(request).slice(0, 8000) : null,
       JSON.stringify(Array.isArray(toolFamilies) ? toolFamilies.map(String).slice(0, 20) : []),
       envelope.id, evaluatorRequired ? 1 : 0, checklist.definition_of_done,
       sessionLabel ? String(sessionLabel).slice(0, 120) : null,
       JSON.stringify(operations ? {...actor,operations} : actor), checklist.nontrivial ? 1 : 0]);
    runId = Number(r.insertId);
    // Link the assignment and run before making either the run or the queue
    // delivery visible. A process exit after commit must leave a recoverable ID.
    if (actor.owner_goal_id) {
      const bound=await sql(`UPDATE harness_goals SET status='delegated',run_id=?
        WHERE workspace_id=? AND project_id=? AND id=? AND user_id=? AND api_key_id=?
        AND status='planned' AND run_id IS NULL`,[runId,ws,pid,actor.owner_goal_id,actor.user_id,actor.api_key_id]);
      if (!operations || bound.affectedRows!==1) throw err('goal_scope_changed','Assignment no longer available.');
    }
    for (let i = 0; i < checklist.items.length; i++) {
      const it = checklist.items[i];
      await sql('INSERT INTO harness_delegated_items (run_id, workspace_id, project_id, ordinal, title, definition_of_done) VALUES (?,?,?,?,?,?)',
        [runId, ws, pid, i, it.title, it.definition_of_done]);
    }
    await sql('UPDATE harness_run_envelopes SET calls_used=calls_used+1 WHERE workspace_id=? AND project_id=? AND id=?',[ws,pid,envelope.id]);
    if (operations) await sql("INSERT INTO jobs (workspace_id,type,payload,run_after) VALUES (?,'harness_delegate_step',?,NOW())",[ws,JSON.stringify({project_id:pid,run_id:runId})]);
    await conn.commit();
  } catch(e) {
    await conn.rollback();
    throw e;
  } finally { conn.release(); }
  const flow = config.harness.runtime && !operations ? {} : await recordFlowRun(ws, pid, actor, { phase: 'started', runId, title: runTitle, status: 'running' });
  if (flow.workflowId) {
    await q('UPDATE harness_delegated_runs SET flow_workflow_id = ?, flow_execution_id = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [flow.workflowId, flow.executionId, runId, ws, pid]);
  }
  const run = await getRun(ws, runId, pid);
  await logRun(ws, pid, run, 'written', `Delegated run #${runId} created: ${runTitle} (${checklist.items.length} items, envelope #${envelope.id}${evaluatorRequired ? ', evaluator-gated' : ''})`, actor);
  return run;
}

// ---------------------------------------------------------------- worker path
const ITEM_STATES = ['pending', 'in_progress', 'done', 'blocked'];

export async function updateProgress(workspaceId, runId, { projectId = null, managed = false, itemId = null, ordinal = null, status, note = undefined, evidence = undefined, actor = {} } = {}) {
  const ws = Number(workspaceId);
  const run = await getRun(ws, runId, projectId, actor, managed);
  if (!run) throw err('not_found', 'delegated run not found in this workspace');
  assertNotHumanTakeover(run);
  assertNotEvaluator(run, actor);
  if (!['running', 'waiting'].includes(run.status)) throw err('run_not_active', `run is ${run.status}; progress is closed`);
  if (!ITEM_STATES.includes(String(status))) throw err('bad_status', `item status must be one of ${ITEM_STATES.join(', ')}`);
  if (config.harness.runtime) {
    const next = run.items.find(i => i.status !== 'done');
    if (run.status !== 'running' || !next || (itemId != null ? next.id !== Number(itemId) : next.ordinal !== Number(ordinal))) throw err('out_of_order','Only the first open step may be updated.');
    if (status === 'done' && (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) || !Object.keys(evidence).length)) throw err('evidence_required','Attach evidence before marking a step done.');
    if (status === 'done') evidence = {...evidence,verified:false,source:'caller'};
  }
  await chargeOrStop(ws, run, actor);
  let item = null;
  if (itemId != null) item = await one('SELECT * FROM harness_delegated_items WHERE id = ? AND run_id = ? AND workspace_id = ? AND project_id = ?', [Number(itemId), run.id, ws,run.project_id]);
  else if (ordinal != null) item = await one('SELECT * FROM harness_delegated_items WHERE run_id = ? AND workspace_id = ? AND project_id=? AND ordinal = ?', [run.id, ws, run.project_id, Number(ordinal)]);
  if (!item) throw err('not_found', 'checklist item not found on this run');
  const changed = await q(`UPDATE harness_delegated_items i JOIN harness_delegated_runs r ON r.id=i.run_id AND r.workspace_id=i.workspace_id AND r.project_id=i.project_id
    SET i.status=?, i.note=?, i.evidence_json=?, i.updated_by_json=?
    WHERE i.id=? AND i.workspace_id=? AND i.project_id=? AND i.status=? AND r.status='running'`,
    [String(status), note !== undefined ? (note == null ? null : String(note).slice(0, 4000)) : item.note,
     evidence !== undefined ? (evidence == null ? null : JSON.stringify(evidence)) : item.evidence_json,
     JSON.stringify(actor || {}), Number(item.id), ws,run.project_id,item.status]);
  if (!changed.affectedRows) throw err('run_changed','Run or item changed, refresh before retrying.');
  return getRun(ws, run.id, run.project_id);
}

// A long wait, held by the dispatcher: the run sleeps until wait_until and a durable
// jobs-queue wake job restores it. The maximum wait is the envelope's wall-clock
// ceiling — a worker cannot park a run past its own budget.
export async function requestWait(workspaceId, runId, { projectId = null, managed = false, seconds, reason = '', actor = {} } = {}) {
  const ws = Number(workspaceId);
  const run = await getRun(ws, runId, projectId, actor, managed);
  if (!run) throw err('not_found', 'delegated run not found in this workspace');
  assertNotHumanTakeover(run);
  assertNotEvaluator(run, actor);
  if (!['running', 'waiting'].includes(run.status)) throw err('run_not_active', `run is ${run.status}; it cannot wait`);
  const secs = Number(seconds);
  if (!Number.isFinite(secs) || secs <= 0) throw err('bad_wait', 'a wait needs a positive number of seconds');
  const env = run.envelope_id ? await getEnvelope(ws, run.envelope_id) : null;
  if (env?.max_wall_ms != null && secs * 1000 + Math.max(0,Date.now()-new Date(env.started_at).getTime()) > Number(env.max_wall_ms)) {
    throw err('wait_exceeds_envelope', `a ${secs}s wait exceeds the run envelope's wall-clock maximum (${Math.round(Number(env.max_wall_ms) / 1000)}s)`);
  }
  await chargeOrStop(ws, run, actor);
  const waitUntil = new Date(Date.now() + secs * 1000);
  const jobId = await enqueue('harness_delegate_wake', { key: `delegate-wake:${run.id}:${waitUntil.getTime()}`, run_id: run.id, project_id:run.project_id },
    { workspaceId: ws, runAfter: waitUntil, dedupe: true });
  await q("UPDATE harness_delegated_runs SET status = 'waiting', wait_until = ?, wait_reason = ?, wake_job_id = ? WHERE id = ? AND workspace_id = ? AND project_id=? AND status IN ('running','waiting')",
    [waitUntil.toISOString().slice(0, 23).replace('T', ' '), String(reason || '').slice(0, 300), jobId, run.id, ws,run.project_id]);
  await logRun(ws, run.project_id, run, 'written', `Delegated run #${run.id} waiting until ${waitUntil.toISOString()} (${String(reason || 'no reason given').slice(0, 120)}) — the dispatcher holds the wait`, actor);
  return getRun(ws, run.id, run.project_id);
}

// The wake job. Every expected path returns done:true (the jobs tick requeues anything
// else forever — the checkpoint poison-loop lesson, Dec 16, 2026).
export async function harnessDelegateWakeHandler(job = {}) {
  const payload = job.payload || job;
  const runId = Number(payload.run_id || 0);
  if (!runId) return { done: true, result: { skipped: 'no_run_id' } };
  if (!job.workspace_id) return {done:true,result:{skipped:'no_workspace_id'}};
  if (!job.payload || !job.id) return {done:true,result:{skipped:'no_scope'}};
  // Legacy queue payloads lack project_id. The workspace and stored wake job still bind that delivery.
  const row = await one('SELECT * FROM harness_delegated_runs WHERE id=? AND workspace_id=? AND wake_job_id=? AND (project_id=? OR ? IS NULL)',
    [runId,job.workspace_id,job.id,payload.project_id ?? null,payload.project_id ?? null]);
  if (!row) return { done: true, result: { skipped: 'run_not_found' } };
  if (row.takeover_state === 'human_control') return { done: true, result: { skipped: 'human_takeover' } };
  if (row.status !== 'waiting') return { done: true, result: { skipped: `status_${row.status}` } };
  if (row.wait_until && new Date(row.wait_until).getTime() > Date.now()) return job.payload ? {done:false,next:new Date(row.wait_until)} : {done:true,result:{skipped:'not_due'}};
  const changed = await q("UPDATE harness_delegated_runs SET status='running', wait_until=NULL, wait_reason=NULL WHERE id=? AND workspace_id=? AND project_id=? AND wake_job_id=? AND status='waiting'",[runId,row.workspace_id,row.project_id,row.wake_job_id]);
  if (!changed.affectedRows) return {done:true,result:{skipped:'changed'}};
  const run = await getRun(Number(row.workspace_id), runId, Number(row.project_id));
  await logRun(Number(row.workspace_id), Number(row.project_id), run, 'written', `Delegated run #${runId} woke from its dispatcher-held wait and is running again`, {});
  return { done: true, result: { woke: runId } };
}
registerJob('harness_delegate_wake', harnessDelegateWakeHandler);

// ---------------------------------------------------------------- the evaluator
// The evaluator run is READ-ONLY by construction: it reads the run, its checklist and
// the work log, checks the outcome against the records (an item counts only when it is
// done AND carries evidence — a fluent summary is not evidence, §3.7), and records its
// verdict. It never touches an item. Its session label is remembered on the run, and
// the worker path refuses that session (assertNotEvaluator).
export async function evaluateRun(workspaceId, runId, { projectId = null, managed = false, actor = {}, note = '' } = {}) {
  const ws = Number(workspaceId);
  const run = await getRun(ws, runId, projectId, actor, managed);
  if (!run) throw err('not_found', 'delegated run not found in this workspace');
  if (['completed', 'reported', 'stopped', 'failed'].includes(run.status)) throw err('run_not_active', `run is ${run.status}; there is nothing to evaluate`);
  const checks = run.items.map((i) => ({
    item_id: i.id, title: i.title, definition_of_done: i.definition_of_done,
    done: i.status === 'done',
    has_evidence: i.evidence != null && (typeof i.evidence !== 'object' || Object.keys(i.evidence).length > 0),
  }));
  let worklogSeen = false;
  if (worklogEnabled()) {
    const { listEntries } = await import('./worklog.js');
    const entries = await listEntries(ws, { projectId: run.project_id, limit: 200 }).catch(() => []);
    worklogSeen = entries.some((e) => e.tool === 'harness/delegate' && String(e.summary || '').includes(`#${run.id}`));
  }
  checks.push({ check: 'work_log_records_the_run', ok: worklogSeen });
  const itemsPass = (!config.harness.runtime || run.managed) && checks.length > 1 && run.items.length > 0 && run.items.every((i) => i.status === 'done') && checks.filter((c) => c.item_id != null).every((c) => c.has_evidence);
  const verdict = itemsPass && worklogSeen ? 'pass' : 'fail';
  const evaluator = { verdict, checks, by: actor || {}, note: String(note || '').slice(0, 1000), at: new Date().toISOString() };
  await q('UPDATE harness_delegated_runs SET evaluator_status = ?, evaluator_json = ?, evaluator_session_label = COALESCE(?, evaluator_session_label) WHERE id = ? AND workspace_id = ? AND project_id=?',
    [verdict === 'pass' ? 'passed' : 'failed', JSON.stringify(evaluator), actor.session_label ? String(actor.session_label).slice(0, 120) : null, run.id, ws,run.project_id]);
  const updated = await getRun(ws, run.id, run.project_id);
  await logRun(ws, run.project_id, updated, 'written', `Delegated run #${run.id} evaluated: ${verdict.toUpperCase()} (${checks.filter((c) => c.item_id != null && c.done && c.has_evidence).length}/${run.items.length} items done with evidence)`, actor);
  return { run: updated, verdict, checks };
}

// ---------------------------------------------------------------- completion
export async function completeRun(workspaceId, runId, { projectId = null, managed = false, summary = '', actor = {} } = {}) {
  const ws = Number(workspaceId);
  const run = await getRun(ws, runId, projectId, actor, managed);
  if (!run) throw err('not_found', 'delegated run not found in this workspace');
  assertNotHumanTakeover(run);
  assertNotEvaluator(run, actor);
  if (run.status === 'completed') throw err('already_completed', 'this run is already completed');
  if (!['running', 'waiting'].includes(run.status)) throw err('run_not_active', `run is ${run.status}; it cannot complete`);
  const open = run.items.filter((i) => i.status !== 'done');
  if (open.length) throw err('items_open', `${open.length} checklist item(s) are not done: ${open.map((i) => i.title).join('; ')}`);
  if (run.evaluator_required && run.evaluator_status !== 'passed') {
    throw err('evaluator_required', run.evaluator_status === 'failed'
      ? 'the evaluator failed this run against the records; fix the work and have it re-evaluated before completing'
      : 'this run crosses the evaluator threshold: a separate read-only evaluator run must pass it before it can be marked complete');
  }
  if (run.envelope_id && !run.managed) await chargeOrStop(ws, run, actor);
  // Caller evidence is useful to the owner but never constitutes verified execution.
  const reported = config.harness.runtime && !run.managed;
  const terminal = reported ? 'reported' : 'completed';
  const claimed = await q("UPDATE harness_delegated_runs SET status=?,completed_at=CURRENT_TIMESTAMP(3),result_json=? WHERE id=? AND workspace_id=? AND project_id=? AND status='running'",
    [terminal,JSON.stringify({ summary: String(summary || '').slice(0, 4000), by: actor || {}, verified:run.managed, evaluator_status: run.evaluator_status }), run.id, ws,run.project_id]);
  if (!claimed.affectedRows) throw err('run_changed','Run no longer active');
  if (!reported) await recordFlowRun(ws, run.project_id, actor, { phase: terminal, runId: run.id, title: run.title, status: 'succeeded', summary: { evaluator_status: run.evaluator_status } });
  await logRun(ws, run.project_id, run, 'written', `Delegated run #${run.id} ${reported ? 'reported by caller, not independently verified' : 'completed'} (${run.items.length} items${run.evaluator_required ? `, evaluator ${run.evaluator_status}` : ''})`, actor);
  let finished = await getRun(ws, run.id, run.project_id);
  // Trigger discipline (§3.5 / Appendix B #4): finishing real work writes the procedure
  // down — as a proposal in the owner's queue, never live on the worker's own say-so.
  if (!reported && finished.nontrivial) {
    try {
      const draft = {
        slug: slugify(finished.title),
        title: finished.title,
        description: `Distilled from delegated run #${finished.id} (${finished.title}) — the worker's own steps, written down.`,
        body_md: [`# ${finished.title}`, '', `Distilled from delegated run #${finished.id}. Definition of done:`, '', finished.definition_of_done || '', '',
          ...finished.items.flatMap((i, n) => [`## ${n + 1}. ${i.title}`, `Done when: ${i.definition_of_done || 'the outcome is verifiably in place'}`, i.note ? `Notes: ${i.note}` : '', ''])].join('\n'),
        references: [],
      };
      const approval = await proposeSop(ws, finished.project_id, draft, { requester: { ...(actor || {}), run_id: finished.id }, source: `delegated run #${finished.id}` });
      await q('UPDATE harness_delegated_runs SET sop_proposal_id = ? WHERE id = ? AND workspace_id = ? AND project_id=?', [approval.id, finished.id, ws,finished.project_id]);
      finished = await getRun(ws, finished.id, finished.project_id);
    } catch { /* a failed proposal never un-completes the run */ }
  }
  return finished;
}
