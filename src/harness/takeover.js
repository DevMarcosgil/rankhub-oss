// Harness Named Run Control — Take Over & Hand Back (migration 897):
// Lets the direct human workspace owner step into an active delegated run, pause AI
// worker mutations (423 human_takeover_active / 403 policy refusal), record verified
// human step completions with owner_takeover provenance, and hand control back to AI
// under an explicit post-handback gate (default: approve_each_action -> Tier 3 queue).
import { q, one } from '../db.js';
import { enqueue } from '../jobs.js';
import { requireControlOwner } from './controls.js';
import { getRun } from './delegation.js';
import { writeEntry, worklogEnabled } from './worklog.js';

export const HANDBACK_GATES = ['approve_each_action', 'policy_default'];

const err = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const positive = (v) => ['number', 'string'].includes(typeof v) && /^[1-9]\d*$/.test(String(v)) && Number.isSafeInteger(Number(v));
const parseJson = (v) => {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
};

const TAKEOVER_VERIFIED = {
  verified: ['owner takeover state recorded in harness_delegated_runs'],
  not_checked: ['external provider side effects already sent before takeover'],
};

async function loadOwnedRun(auth, projectId, runId) {
  requireControlOwner(auth);
  if (!positive(projectId) || !positive(runId)) {
    throw err(404, 'not_found', 'Delegated run not found in this project.');
  }
  const ws = Number(auth.workspace.id);
  const pid = Number(projectId);
  const id = Number(runId);
  const userId = Number(auth.user.id);
  const row = await one(
    'SELECT * FROM harness_delegated_runs WHERE workspace_id = ? AND project_id = ? AND id = ?',
    [ws, pid, id],
  );
  if (!row) throw err(404, 'not_found', 'Delegated run not found in this project.');
  return { ws, pid, id, userId, row };
}

async function logTakeover(ws, pid, userId, id, action, summary, response) {
  if (!worklogEnabled()) return;
  await writeEntry({
    workspaceId: ws,
    projectId: pid,
    tool: 'harness/takeover',
    actor: { kind: 'session', user_id: userId },
    request: { run_id: id, action },
    response,
    approver: { kind: 'owner', user_id: userId, decision: action },
    resultState: response,
    state: 'written',
    summary,
    verified: TAKEOVER_VERIFIED,
  });
}

export async function takeOverRun(auth, projectId, runId, { note = '' } = {}) {
  const { ws, pid, id, userId, row } = await loadOwnedRun(auth, projectId, runId);
  if (!['running', 'waiting'].includes(row.status)) {
    throw err(409, 'run_not_active', `Delegated run #${id} is ${row.status} and cannot be taken over.`);
  }
  const cleanNote = String(note || '').trim().slice(0, 1000) || null;
  const changed = await q(
    `UPDATE harness_delegated_runs
        SET takeover_state = 'human_control',
            takeover_by_user_id = ?,
            takeover_at = CURRENT_TIMESTAMP(3),
            takeover_note = ?,
            handback_gate = 'approve_each_action',
            status = 'waiting',
            wait_reason = 'human_takeover'
      WHERE workspace_id = ? AND project_id = ? AND id = ? AND status IN ('running', 'waiting')`,
    [userId, cleanNote, ws, pid, id],
  );
  if (!changed.affectedRows) {
    throw err(409, 'run_changed', 'Delegated run changed concurrently; refresh before taking over.');
  }
  await logTakeover(
    ws,
    pid,
    userId,
    id,
    'takeover',
    `Owner took over delegated run #${id}${cleanNote ? `: ${cleanNote.slice(0, 160)}` : ''}`,
    { run_id: id, takeover_state: 'human_control', handback_gate: 'approve_each_action' },
  );
  return getRun(ws, id, pid);
}

export async function completeTakeoverStep(auth, projectId, runId, { itemId = null, ordinal = null, note = '' } = {}) {
  const { ws, pid, id, userId, row } = await loadOwnedRun(auth, projectId, runId);
  if (row.takeover_state !== 'human_control') {
    throw err(409, 'takeover_not_active', 'Take over the delegated run before recording a human step.');
  }
  let item = null;
  if (itemId != null && itemId !== '') {
    item = await one(
      'SELECT * FROM harness_delegated_items WHERE workspace_id = ? AND project_id = ? AND run_id = ? AND id = ?',
      [ws, pid, id, Number(itemId)],
    );
  } else if (ordinal != null && ordinal !== '') {
    item = await one(
      'SELECT * FROM harness_delegated_items WHERE workspace_id = ? AND project_id = ? AND run_id = ? AND ordinal = ?',
      [ws, pid, id, Number(ordinal)],
    );
  } else {
    item = await one(
      "SELECT * FROM harness_delegated_items WHERE workspace_id = ? AND project_id = ? AND run_id = ? AND status <> 'done' ORDER BY ordinal ASC, id ASC LIMIT 1",
      [ws, pid, id],
    );
  }
  if (!item) throw err(404, 'item_not_found', 'No matching open checklist step found on this run.');
  const cleanNote = String(note || '').trim().slice(0, 4000) || null;
  const evidence = {
    verified: true,
    source: 'owner_takeover',
    completed_by_user_id: userId,
    note: cleanNote,
    completed_at: new Date().toISOString(),
  };
  await q(
    `UPDATE harness_delegated_items
        SET status = 'done',
            note = COALESCE(?, note),
            evidence_json = ?,
            updated_by_json = ?
      WHERE workspace_id = ? AND project_id = ? AND run_id = ? AND id = ?`,
    [cleanNote, JSON.stringify(evidence), JSON.stringify({ kind: 'owner_takeover', user_id: userId }), ws, pid, id, Number(item.id)],
  );
  await logTakeover(
    ws,
    pid,
    userId,
    id,
    'complete_step',
    `Owner completed step ${Number(item.ordinal) + 1} on delegated run #${id}: ${String(item.title || '').slice(0, 140)}`,
    { run_id: id, item_id: Number(item.id), ordinal: Number(item.ordinal), source: 'owner_takeover' },
  );
  return getRun(ws, id, pid);
}

export async function handBackRun(auth, projectId, runId, { note = '', gate = 'approve_each_action' } = {}) {
  const { ws, pid, id, userId, row } = await loadOwnedRun(auth, projectId, runId);
  if (row.takeover_state !== 'human_control') {
    throw err(409, 'takeover_not_active', 'Delegated run is not currently under human takeover control.');
  }
  const chosenGate = String(gate || 'approve_each_action').trim();
  if (!HANDBACK_GATES.includes(chosenGate)) {
    throw err(400, 'invalid_gate', `Hand-back gate must be one of: ${HANDBACK_GATES.join(', ')}.`);
  }
  const cleanNote = String(note || '').trim().slice(0, 1000) || row.takeover_note || null;
  const changed = await q(
    `UPDATE harness_delegated_runs
        SET takeover_state = 'handed_back',
            handback_gate = ?,
            takeover_note = ?,
            status = 'running',
            wait_until = NULL,
            wait_reason = NULL
      WHERE workspace_id = ? AND project_id = ? AND id = ? AND takeover_state = 'human_control'`,
    [chosenGate, cleanNote, ws, pid, id],
  );
  if (!changed.affectedRows) {
    throw err(409, 'run_changed', 'Delegated run takeover state changed concurrently.');
  }
  const actorObj = parseJson(row.actor_json);
  if (Array.isArray(actorObj?.operations)) {
    await enqueue('harness_delegate_step', { project_id: pid, run_id: id }, { workspaceId: ws });
  }
  await logTakeover(
    ws,
    pid,
    userId,
    id,
    'handback',
    `Owner handed delegated run #${id} back to AI (gate: ${chosenGate})`,
    { run_id: id, takeover_state: 'handed_back', handback_gate: chosenGate },
  );
  return getRun(ws, id, pid);
}
