// src/field/offline-field.js — G-18 offline field mode (flag OFFLINE_FIELD, default off).
//
// The BQ-21 offline queue (public/offline-queue.js + POST /field/offline/replay) covered notes,
// tasks, checklists, timers and board moves, and deliberately refused every money write. G-18
// completes the mode behind its own flag:
//   * money-class writes (cost lines, A/P, A/R, line edits, mark-paid, pick-bid, job value) MAY
//     queue offline, under a ledger-grade rule: the device must carry the job revision it saw
//     (base_revision, from the offline snapshot) and the write applies only when the server's
//     revision still matches. A stale or missing base is a CONFLICT — never merged, never
//     silently applied — persisted in field_offline_sync_events (migration 955) with the device
//     payload preserved for an owner decision.
//   * state-class writes (board move, job update, set-value) use the same base check with the
//     state rule name; a mismatch is a conflict too (someone else moved it first).
//   * note-class writes (notes, checklist, tasks, timers — the legacy BQ-21 set) are append-only
//     inserts, so they merge by landing in queued order: rule append_merge, no base check.
//   * GET /field/offline/snapshot gives the device its offline read model (jobs with revisions)
//     to cache in IndexedDB; GET /field/offline/conflicts + POST .../resolve are the owner's
//     conflict inbox. keep_device re-runs the preserved write exactly once, and only while the
//     server revision still equals the revision recorded at conflict time; otherwise the
//     conflict stays open with a fresh server revision recorded in the message.
// With the flag off none of this exists: the replay endpoint keeps the exact legacy action set
// and writes no sync events, and the snapshot/conflict routes 404.
import { q, one } from '../db.js';

// tool -> action -> sync class. Anything not listed here is NOT queueable offline.
export const OFFLINE_FIELD_ACTIONS = {
  job: {
    // note class — the legacy BQ-21 set (append-only, merges by landing)
    'add-note': 'note', 'toggle-item': 'note', 'set-value': 'note', 'note-item': 'note',
    'add-task': 'note', 'complete-task': 'note', 'start-timer': 'note', 'stop-timer': 'note',
    // state class — base-checked
    'update': 'state',
    // money class — ledger-grade base check, never merged
    'add-cost': 'money', 'add-ap': 'money', 'add-ar': 'money', 'edit-line': 'money',
    'remove-line': 'money', 'mark-paid': 'money', 'mark-unpaid': 'money',
    'mark-ar-paid': 'money', 'mark-ar-unpaid': 'money', 'pick-bid': 'money', 'apply-value': 'money',
  },
  board: { 'move': 'state' },
};

export function classifyOfflineAction(tool, action) {
  return OFFLINE_FIELD_ACTIONS[tool]?.[action] || null;
}

// The named conflict rules. baseRevision: the job revision the device saw (null = not carried).
// serverRevision: the job revision on the server now (null = job not visible/gone).
export function decideOfflineSync({ syncClass, baseRevision, serverRevision }) {
  if (syncClass === 'note') return { apply: true, rule: 'append_merge' };
  if (serverRevision == null) return { apply: false, rule: 'job_not_visible', message: 'That job is not on the server anymore, or this login may not see it.' };
  if (baseRevision == null) {
    return syncClass === 'money'
      ? { apply: false, rule: 'money_base_missing', message: 'This money change was saved offline without the job version it was based on, so it was not applied. Review it and re-enter it online.' }
      : { apply: false, rule: 'state_base_missing', message: 'This change was saved offline without the job version it was based on, so it was not applied.' };
  }
  if (Number(baseRevision) !== Number(serverRevision)) {
    return syncClass === 'money'
      ? { apply: false, rule: 'money_base_mismatch', message: 'This money change was based on an older version of the job and the job changed while you were offline. It was not applied — money records are never merged.' }
      : { apply: false, rule: 'state_base_mismatch', message: 'This job changed while you were offline, so this change was not applied over the newer version.' };
  }
  return { apply: true, rule: syncClass === 'money' ? 'money_base_match' : 'base_match' };
}

const cleanPayload = (fields) => {
  const out = {};
  for (const [k, v] of Object.entries(fields && typeof fields === 'object' ? fields : {})) {
    if (['action', '_csrf', 'run', 'confirm', 'format', 'base_revision'].includes(k)) continue;
    if (typeof v === 'string' || typeof v === 'number') out[k] = String(v).slice(0, 2000);
  }
  return out;
};

export async function recordSyncEvent(e) {
  try {
    await q(`INSERT IGNORE INTO field_offline_sync_events
      (workspace_id, project_id, job_id, user_id, idem_key, tool, action, sync_class, rule, outcome, base_revision, server_revision, payload_json, message, status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [e.workspaceId, e.projectId || 0, e.jobId || null, e.userId || null, String(e.idemKey).slice(0, 64), String(e.tool || '').slice(0, 16),
     String(e.action || '').slice(0, 40), e.syncClass || 'note', e.rule || '', e.outcome,
     e.baseRevision ?? null, e.serverRevision ?? null,
     e.outcome === 'conflict' ? JSON.stringify(cleanPayload(e.fields)) : null,
     String(e.message || '').slice(0, 255), e.outcome === 'conflict' ? 'open' : 'closed']);
  } catch { /* the ledger is evidence, never a reason to fail the write itself */ }
}

export async function jobRevision(workspaceId, projectId, jobId) {
  if (!jobId) return null;
  const row = await one('SELECT revision FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, workspaceId, projectId]).catch(() => null);
  return row ? Number(row.revision || 1) : null;
}

// The device's offline read model: the project's live jobs with the revision each money/state
// write must be based on. No money amounts, no customer contact details beyond the job's own
// company/address fields the field pages already show the crew.
export async function offlineSnapshot(workspaceId, projectId) {
  const rows = await q(`SELECT id, job_code, status, company, address, type, revision, updated_at
    FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 500`, [workspaceId, projectId]);
  return {
    project_id: Number(projectId),
    taken_at: new Date().toISOString(),
    jobs: rows.map(r => ({
      id: Number(r.id), job_code: r.job_code, status: r.status, company: r.company || '',
      address: r.address || '', type: r.type || '', revision: Number(r.revision || 1),
      updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    })),
  };
}

export async function listOpenConflicts(workspaceId, projectId) {
  const rows = await q(`SELECT id, job_id, idem_key, tool, action, sync_class, rule, base_revision, server_revision, payload_json, message, created_at
    FROM field_offline_sync_events WHERE workspace_id=? AND project_id=? AND outcome='conflict' AND status='open' ORDER BY created_at, id LIMIT 200`, [workspaceId, projectId]);
  return rows.map(r => ({ ...r, id: Number(r.id), job_id: r.job_id == null ? null : Number(r.job_id), payload: safeJson(r.payload_json) }));
}

const safeJson = (s) => { try { return s ? JSON.parse(s) : {}; } catch { return {}; } };

// Resolve one open conflict. keep_server just closes it. keep_device re-runs the preserved write
// through runReplay (the route's own replay runner) exactly once, and only while the job's
// server revision still equals the revision recorded when the conflict was raised.
export async function resolveConflict({ workspaceId, projectId, userId, conflictId, resolution, runReplay }) {
  const row = await one(`SELECT * FROM field_offline_sync_events WHERE id=? AND workspace_id=? AND project_id=? AND outcome='conflict' AND status='open'`, [conflictId, workspaceId, projectId]);
  if (!row) return { ok: false, status: 404, error: 'not_found', message: 'That conflict is not open.' };
  if (resolution === 'keep_server') {
    await q(`UPDATE field_offline_sync_events SET status='resolved', resolution='keep_server', resolved_by=?, resolved_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?`, [userId || null, row.id, workspaceId, projectId]);
    return { ok: true, resolution, applied: false };
  }
  if (resolution !== 'keep_device') return { ok: false, status: 400, error: 'bad_request', message: 'Resolution must be keep_server or keep_device.' };
  const nowRevision = await jobRevision(workspaceId, projectId, row.job_id);
  if (nowRevision == null || Number(nowRevision) !== Number(row.server_revision)) {
    return { ok: false, status: 409, error: 'conflict_moved', message: 'The job changed again since this conflict was recorded. It stays open — review the newest version first.' };
  }
  const out = await runReplay({ tool: row.tool, action: row.action, fields: safeJson(row.payload_json), jobId: row.job_id });
  if (!out.ok) return { ok: false, status: out.status || 409, error: 'replay_refused', message: out.message || 'The server refused the preserved write.' };
  await q(`UPDATE field_offline_sync_events SET status='resolved', resolution='keep_device', resolved_by=?, resolved_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?`, [userId || null, row.id, workspaceId, projectId]);
  return { ok: true, resolution, applied: true };
}
