// src/crm/workflow-g-ops.js - GHL parity lane G: write and test actions that need workflows.js (retry a failed enrollment, replay it from a
// chosen step, test one step or one trigger alone, copy steps from one workflow into another). Flags: CRM_WORKFLOW_RETRY_RUN and
// CRM_WORKFLOW_COPY_STEPS (default off: each action answers 404 as if it did not exist). Every query filters by workspace and project.
import { q, one } from '../db.js';
import { tx, fail, idOf } from './store.js';
import { enqueue } from '../jobs.js';
import * as wf from './workflows.js';
import { routerRules } from './workflow-w44.js';
import { gOn, narrateTrigger, REPEAT_RISK_STEP } from './workflow-g.js';

// steps drawn like If/Else on the canvas (public/workflow-graph.js isIf): an empty then/else arm falls to the next step in the list
const IF_LIKE = new Set(['if_else', 'split_a_b', 'whatsapp_window_check']);
const need = (flag) => { if (!gOn(flag)) fail(404, 'Not available'); };
const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true';
const parse = (v) => (typeof v === 'string' ? JSON.parse(v || '{}') : v || {});

// ---------- retry a failed enrollment, from the failed step or a chosen one (D-A3-015) ----------
// Only a failed enrollment can be retried. It goes back to active at that step; the normal runner then runs it exactly as it would have.
export async function retryRun(scope, input) {
  need('workflowRetryRun');
  const runId = idOf(input.run_id, 'Enrollment');
  const out = await tx(async (db) => {
    const run = await db.get('SELECT * FROM crm_workflow_runs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [runId, scope.workspaceId, scope.projectId]);
    if (!run) fail(404, 'Enrollment not found');
    await wf.ownedWorkflow(db, scope, run.workflow_id, true); // folder permission to edit, as for any change to this workflow
    if (run.status !== 'failed') fail(409, 'Only a failed enrollment can be retried');
    if (Number(run.seq) >= 500) fail(409, 'This enrollment hit the step limit (a loop); fix the workflow, then add the contact again');
    const v = await db.get('SELECT definition FROM crm_workflow_versions WHERE id=? AND workspace_id=? AND project_id=?', [run.version_id, scope.workspaceId, scope.projectId]);
    const steps = parse(v?.definition).steps || [];
    const stepId = String(input.step_id || run.current_step || '');
    if (!steps.some((s) => s.id === stepId)) fail(400, 'That step is not in the version this enrollment runs');
    // Replaying from an earlier step repeats what ran after it (the charge and invoice keys follow seq, so a new seq charges again): it needs
    // confirm=1, and confirm_repeat=1 too when a send or money step lies between the chosen step and the failed one.
    const failedAt = steps.findIndex((s) => s.id === run.current_step); const fromAt = steps.findIndex((s) => s.id === stepId);
    if (input.step_id && stepId !== run.current_step) {
      if (!truthy(input.confirm)) fail(409, 'Replaying from another step runs the steps after it again. Confirm to continue');
      const again = fromAt >= 0 && failedAt > fromAt ? steps.slice(fromAt, failedAt).filter((s) => REPEAT_RISK_STEP.test(String(s.type))) : [];
      if (again.length && !truthy(input.confirm_repeat)) fail(409, `Replaying from ${stepId} sends or charges again (${again.map((s) => s.name || s.id).slice(0, 5).join(', ')}). Send confirm_repeat=1 to accept that`);
    }
    await db.run("UPDATE crm_workflow_runs SET status='active', current_step=?, last_error='', next_run_at=NULL, wait_event=NULL, wait_step_id=NULL, wait_timeout_step=NULL, wait_result=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [stepId, run.id, scope.workspaceId, scope.projectId]);
    await db.run('INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, run.id, Number(run.seq), stepId, 'retry', 'skipped', input.step_id ? `Replay from ${stepId} asked by the team` : 'Retry asked by the team']);
    await db.run('UPDATE crm_workflow_runs SET seq=seq+1 WHERE id=? AND workspace_id=? AND project_id=?', [run.id, scope.workspaceId, scope.projectId]);
    db.after(() => enqueue(wf.RUN_JOB, { key: `run:${run.id}`, runId: run.id }, { workspaceId: scope.workspaceId, dedupe: true }));
    return { run_id: run.id, step_id: stepId, status: 'active' };
  });
  return out;
}

// ---------- test one step alone (D-A3-015): a dry run, nothing is written or sent ----------
export async function testStep(scope, input) {
  need('workflowRetryRun');
  const w = await wf.readWorkflow(scope, input.workflow_id);
  const def = wf.validateDefinition(w.draft, { stopKept: w.draft?.settings?.stop_on_response === true, routersKept: 'all' });
  const step = def.steps.find((s) => s.id === String(input.step_id || ''));
  if (!step) fail(404, 'Step not found');
  let contactId = null;
  if (input.contact_id != null && input.contact_id !== '') {
    const c = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    contactId = c.id;
  }
  const run = { id: 0, workflow_id: w.id, workspace_id: scope.workspaceId, project_id: scope.projectId, contact_id: contactId, context: '{}', seq: 0 };
  const res = await wf.executeStep({ all: q, get: one, run: q }, scope, run, step, def, { dry: true });
  return { step: step.id, type: step.type, outcome: res.outcome, detail: res.detail, next: res.next ?? '', writes: 0 };
}

// ---------- test one trigger alone (D-A3-015): does this sample event pass the trigger's filters? ----------
// Pure: the event fields you type are matched against the saved draft's filters. Tag, workflow and other database filters are not checked.
export async function testTrigger(scope, input) {
  need('workflowRetryRun');
  const w = await wf.readWorkflow(scope, input.workflow_id);
  const trig = w.draft?.trigger || {};
  let payload = input.payload;
  if (typeof payload === 'string') { try { payload = JSON.parse(payload || '{}'); } catch { fail(400, 'The sample event must be valid JSON'); } }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail(400, 'The sample event must be a JSON object');
  const label = wf.catalogue().triggers.find((t) => t.key === trig.type)?.label || '';
  return { trigger: trig.type || '', line: narrateTrigger(label, trig.filters), matches: !!trig.type && wf.matches(trig.filters, payload), note: 'Checks the event fields only; tag and other contact filters are not tested here.' };
}

// ---------- copy steps into another workflow (D-A3-018) ----------
const POINTERS = ['then', 'else', 'target', 'timeout_to', 'default_to', 'r1_then', 'r2_then', 'r3_then', 'r4_then', 'r5_then'];
const AI_CHOICE_FIELDS = ['choices', 'intents'];
const LOOP_POINTERS = ['body', 'done']; // lane F loop step (merge of lanes F and G): step pointers on a loop only ('body' is message text on a send step)
// Pure: the copies of `chosen` (source steps, in source order) with fresh ids not in `taken`, pointers rewired inside the copy. A pointer
// to a step that was not copied becomes "end" (never dropped: an empty branch arm would run the next step instead); an empty arm of an
// If/Else or Router is written out explicitly for the same reason; a step that fell through to a step not copied now ends there.
export function copyPlan(source, chosenIds, taken) {
  const ids = new Set(chosenIds.map(String));
  const chosen = source.steps.filter((s) => ids.has(s.id));
  const fresh = new Map(); let n = 0;
  for (const s of chosen) { let id; do { id = `cp${++n}`; } while (taken.has(id) || [...fresh.values()].includes(id)); fresh.set(s.id, id); }
  const map1 = (t) => (t === 'end' ? 'end' : fresh.has(t) ? fresh.get(t) : 'end');
  const copies = chosen.map((s) => {
    const c = structuredClone(s); c.id = fresh.get(s.id);
    const nxt = wf.nextInOrder(source, s);
    const fall = nxt && fresh.has(nxt) ? fresh.get(nxt) : 'end';
    for (const k of POINTERS) {
      const t = c.config?.[k]; if (t == null || t === '') continue;
      c.config[k] = map1(t);
    }
    for (const k of AI_CHOICE_FIELDS) { // "label=step id" lines
      if (typeof c.config?.[k] !== 'string') continue;
      c.config[k] = c.config[k].split('\n').map((l) => { const i = l.lastIndexOf('='); if (i <= 0) return l; const to = l.slice(i + 1).trim(); return to ? `${l.slice(0, i)}=${map1(to)}` : l; }).join('\n');
    }
    if (IF_LIKE.has(c.type)) for (const k of ['then', 'else']) if (!c.config[k]) c.config[k] = fall;
    if (c.type === 'router') {
      if (!c.config.else) c.config.else = fall;
      for (const r of routerRules(c.config)) if (!c.config[`r${r.n}_then`]) c.config[`r${r.n}_then`] = fall;
    }
    if (c.type === 'loop') { const cf = c.config || (c.config = {}); for (const k of LOOP_POINTERS) cf[k] = cf[k] == null || cf[k] === '' ? fall : map1(cf[k]); } // an empty arm falls to the next step in the list, like If/Else
    if (c.type !== 'end') c.next = fall;
    else delete c.next;
    return c;
  });
  return { copies, map: Object.fromEntries(fresh) };
}
export async function copySteps(scope, input) {
  need('workflowCopySteps');
  const from = await wf.readWorkflow(scope, input.from_workflow_id); // view access to the source (its folder permission applies)
  const stepIds = (Array.isArray(input.step_ids) ? input.step_ids : String(input.step_ids ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  if (!stepIds.length) fail(400, 'Choose at least one step to copy');
  if (stepIds.length > 50) fail(400, 'Copy up to 50 steps at a time');
  const have = new Set((from.draft.steps || []).map((s) => s.id));
  const missing = stepIds.find((id) => !have.has(id));
  if (missing) fail(404, `Step ${missing.slice(0, 40)} is not in the source workflow`);
  const picked = from.draft.steps.filter((s) => stepIds.includes(s.id));
  if (picked.some((s) => s.type === 'webhook_custom_webhook' && String(s.config?.url || '').trim())) fail(400, 'A webhook step with its own request is not copied (it carries a URL and headers); add it again in the target');
  let result;
  await wf.editDraft(scope, { workflow_id: input.to_workflow_id, revision: input.revision }, (def) => {
    const taken = new Set(def.steps.map((s) => s.id));
    const plan = copyPlan({ steps: from.draft.steps }, stepIds, taken);
    const last = def.steps[def.steps.length - 1];
    if (last && last.type !== 'end') { // what ran before still stops where it did; the copies wait, unconnected, for the team to wire them
      if (!last.next) last.next = 'end';
      const c = last.config || (last.config = {});
      if (IF_LIKE.has(last.type)) for (const k of ['then', 'else']) if (!c[k]) c[k] = 'end'; // the canvas fills an empty arm with the next step in the list: that would be the first copy
      if (last.type === 'router') { if (!c.else) c.else = 'end'; for (const r of routerRules(c)) if (!c[`r${r.n}_then`]) c[`r${r.n}_then`] = 'end'; }
      if (last.type === 'loop') for (const k of LOOP_POINTERS) if (!c[k]) c[k] = 'end'; // lane F loop: same reason
    }
    def.steps.push(...plan.copies);
    result = { copied: plan.copies.length, ids: plan.map };
    return def;
  }).then((r) => { result.id = r.id; result.revision = r.revision; });
  return result;
}
