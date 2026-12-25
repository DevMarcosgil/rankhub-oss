// Harness Routines Inbox, Deterministic Routine Preflight Validation, Reply-to-Task
// conversion, and Scheduled Routine Scan Runner (flag FLOWS_ROUTINES).
//
// Standing scan routines (src/flows/routines.js) inspect a project's own records
// and write findings to va_routine_findings (migrations 815 + 896). They never
// send messages or mutate customer records on their own. This module provides:
//   - Routines Inbox: unread/acked/done/resolved counts + enriched findings list
//   - Acknowledge / mark done / reopen triage with Wave 2 work-log attribution
//   - Reply -> Create CRM task: converts a finding reply into a real crm_tasks row
//     scoped to (workspace_id, project_id), verifying any linked contact/job/document
//     belongs to the same tenant and project before linking
//   - Deterministic Routine Preflight: read-only readiness check for every standing
//     routine (flags, workspace app entitlements, installed flow blueprints)
//   - On-demand & scheduled daily/weekly scan execution (flows_routine_scan job)
import crypto from 'node:crypto';
import { q, one, getPool } from '../db.js';
import { config } from '../config.js';
import { appsFor } from '../entitlements.js';
import { registerJob, enqueue } from '../jobs.js';
import { ROUTINE_CATALOG, ROUTINE_SCANNERS, isRoutinesEnabled, runRoutineScan } from '../flows/routines.js';
import { RSI_FLAG, isRsiSeoAeoEnabled } from '../flows/rsi-seo.js';
import { SHIFT_REVIEW_ROUTINE } from './shift-review.js';
import { worklogEnabled, writeEntry as writeWorkLogEntry } from './worklog.js';

export const routinesInboxEnabled = () => !!config.flows?.routinesEnabled || isRoutinesEnabled();

const err = (code, message, statusCode = 422) => Object.assign(new Error(message), { code, statusCode });
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

const ROUTINE_REQUIRED_APPS = Object.freeze({
  'photo-completeness-check': ['field'],
  'after-hours-coverage': ['crm'],
  'inbox-triage': ['crm'],
  'board-truth-audit': ['field', 'crm'],
  'speed-to-lead-first-text': ['crm'],
  'bid-followup-cadence': ['field', 'crm'],
  'estimate-aging-chase': ['crm'],
  'review-ask-after-paid': ['field', 'crm'],
  'board-vs-bank-truth': ['crm'],
  'ai-allergic-prospect-sweep': ['seo', 'crm'],
  'board-cleanup-sweep': ['field', 'crm'],
  'harness-shift-review': [],
});

async function assertProjectInWorkspace(workspaceId, projectId) {
  const ws = Number(workspaceId);
  const pid = Number(projectId);
  if (!ws || !pid) throw err('project_required', 'Project scope is required.', 400);
  const project = await one('SELECT id, name, domain FROM projects WHERE id = ? AND workspace_id = ?', [pid, ws]);
  if (!project) throw err('not_found', 'No such project in this workspace.', 404);
  return { ws, pid, project };
}

function routineMetaMap() {
  const map = new Map();
  for (const r of ROUTINE_CATALOG) map.set(r.key, r);
  map.set(SHIFT_REVIEW_ROUTINE.key, { ...SHIFT_REVIEW_ROUTINE, routine_id: 'H-05' });
  return map;
}

function shapeFinding(row, metaMap) {
  const meta = metaMap.get(row.routine_key) || null;
  return {
    id: Number(row.id),
    workspace_id: Number(row.workspace_id),
    project_id: Number(row.project_id),
    routine_key: row.routine_key,
    routine_id: meta?.routine_id || null,
    routine_name: meta?.name || row.routine_key,
    cadence: meta?.cadence || null,
    finding_key: row.finding_key,
    check_key: row.check_key,
    severity: row.severity || 'info',
    title: row.title,
    detail: parseJson(row.detail_json),
    status: row.status,
    unread: row.status === 'open',
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    resolved_at: row.resolved_at || null,
    acked_at: row.acked_at || null,
    acked_by_user_id: row.acked_by_user_id == null ? null : Number(row.acked_by_user_id),
    task_id: row.task_id == null ? null : Number(row.task_id),
    reply_note: row.reply_note || null,
  };
}

export async function listRoutinesInbox(workspaceId, projectId, { status = null, routineKey = null, limit = 100 } = {}) {
  const { ws, pid } = await assertProjectInWorkspace(workspaceId, projectId);
  const countRows = await q(
    'SELECT status, COUNT(*) AS n FROM va_routine_findings WHERE workspace_id = ? AND project_id = ? GROUP BY status',
    [ws, pid]
  );
  const counts = { unread: 0, open: 0, acked: 0, done: 0, resolved: 0, total: 0 };
  for (const r of countRows) {
    const n = Number(r.n || 0);
    counts.total += n;
    if (Object.hasOwn(counts, r.status)) counts[r.status] = n;
  }
  counts.unread = counts.open;

  const maxRows = Math.min(Math.max(Number(limit) || 100, 1), 300);
  const metaMap = routineMetaMap();
  let rows;
  if (status && routineKey) {
    rows = await q(
      `SELECT * FROM va_routine_findings
       WHERE workspace_id = ? AND project_id = ? AND status = ? AND routine_key = ?
       ORDER BY FIELD(status, 'open', 'acked', 'done', 'resolved'), last_seen_at DESC, id DESC LIMIT ?`,
      [ws, pid, String(status), String(routineKey), maxRows]
    );
  } else if (status) {
    rows = await q(
      `SELECT * FROM va_routine_findings
       WHERE workspace_id = ? AND project_id = ? AND status = ?
       ORDER BY last_seen_at DESC, id DESC LIMIT ?`,
      [ws, pid, String(status), maxRows]
    );
  } else if (routineKey) {
    rows = await q(
      `SELECT * FROM va_routine_findings
       WHERE workspace_id = ? AND project_id = ? AND routine_key = ?
       ORDER BY FIELD(status, 'open', 'acked', 'done', 'resolved'), last_seen_at DESC, id DESC LIMIT ?`,
      [ws, pid, String(routineKey), maxRows]
    );
  } else {
    rows = await q(
      `SELECT * FROM va_routine_findings
       WHERE workspace_id = ? AND project_id = ? AND status IN ('open', 'acked', 'done')
       ORDER BY FIELD(status, 'open', 'acked', 'done'), FIELD(severity, 'urgent', 'error', 'warn', 'info'), last_seen_at DESC, id DESC LIMIT ?`,
      [ws, pid, maxRows]
    );
  }
  return { counts, findings: rows.map((r) => shapeFinding(r, metaMap)) };
}

async function logInboxAction(workspaceId, projectId, { actor, action, summary, verifiedIds }) {
  if (!worklogEnabled()) return;
  await writeWorkLogEntry({
    workspaceId: Number(workspaceId),
    projectId: Number(projectId),
    tool: 'harness/routines',
    actor: actor || { kind: 'session' },
    request: { tool: 'harness/routines', action },
    response: { state: 'ok', status: 200 },
    state: 'written',
    summary,
    verified: {
      verified: verifiedIds,
      not_checked: ['underlying customer communications were not sent'],
    },
  }).catch(() => {});
}

export async function ackFinding(workspaceId, projectId, findingId, { userId = null, status = 'acked', actor = null } = {}) {
  const { ws, pid } = await assertProjectInWorkspace(workspaceId, projectId);
  const fid = Number(findingId);
  if (!fid) throw err('finding_id_required', 'finding_id is required.', 400);
  const nextStatus = ['acked', 'done', 'open'].includes(String(status)) ? String(status) : 'acked';
  const existing = await one(
    'SELECT * FROM va_routine_findings WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [fid, ws, pid]
  );
  if (!existing) throw err('not_found', 'No such routine finding in this project.', 404);
  if (nextStatus === 'open') {
    await q(
      "UPDATE va_routine_findings SET status = 'open', acked_at = NULL, acked_by_user_id = NULL WHERE id = ? AND workspace_id = ? AND project_id = ?",
      [fid, ws, pid]
    );
  } else {
    await q(
      'UPDATE va_routine_findings SET status = ?, acked_at = CURRENT_TIMESTAMP(3), acked_by_user_id = ? WHERE id = ? AND workspace_id = ? AND project_id = ?',
      [nextStatus, userId ? Number(userId) : null, fid, ws, pid]
    );
  }
  const updated = await one('SELECT * FROM va_routine_findings WHERE id = ? AND workspace_id = ? AND project_id = ?', [fid, ws, pid]);
  await logInboxAction(ws, pid, {
    actor: actor || { kind: 'session', user_id: userId ? Number(userId) : null },
    action: nextStatus,
    summary: `Routine finding #${fid} marked ${nextStatus}`,
    verifiedIds: [`va_routine_findings:${fid}`],
  });
  return shapeFinding(updated, routineMetaMap());
}

function parseDueAt(dueDate) {
  const raw = String(dueDate || '').trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw} 17:00:00`;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 19).replace('T', ' ');
}

export async function replyFindingToTask(workspaceId, projectId, findingId, {
  replyText,
  dueDate = null,
  priority = 'normal',
  userId = null,
  assigneeId = null,
  markStatus = 'done',
  actor = null,
} = {}) {
  const { ws, pid } = await assertProjectInWorkspace(workspaceId, projectId);
  const fid = Number(findingId);
  if (!fid) throw err('finding_id_required', 'finding_id is required.', 400);
  const note = String(replyText || '').trim().slice(0, 1000);
  if (!note) throw err('reply_required', 'Enter a reply or task instruction for this finding.', 422);

  const existing = await one(
    'SELECT * FROM va_routine_findings WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [fid, ws, pid]
  );
  if (!existing) throw err('not_found', 'No such routine finding in this project.', 404);

  const detail = parseJson(existing.detail_json) || {};
  let jobId = null;
  let contactId = null;
  let documentId = null;

  const candidateJobId = Number(detail.job_id || (Array.isArray(detail.job_ids) ? detail.job_ids[0] : 0) || 0) || null;
  if (candidateJobId) {
    const job = await one(
      'SELECT id, contact_id FROM field_jobs WHERE id = ? AND workspace_id = ? AND project_id = ? AND deleted_at IS NULL',
      [candidateJobId, ws, pid]
    );
    if (job) {
      jobId = Number(job.id);
      if (job.contact_id) contactId = Number(job.contact_id);
    }
  }
  const candidateContactId = Number(detail.contact_id || contactId || 0) || null;
  if (candidateContactId) {
    const contact = await one(
      'SELECT id FROM crm_contacts WHERE id = ? AND workspace_id = ? AND project_id = ? AND deleted_at IS NULL',
      [candidateContactId, ws, pid]
    );
    contactId = contact ? Number(contact.id) : null;
  }
  const candidateDocId = Number(detail.document_id || detail.invoice_id || detail.estimate_id || 0) || null;
  if (candidateDocId) {
    const doc = await one(
      'SELECT id FROM crm_documents WHERE id = ? AND workspace_id = ? AND project_id = ?',
      [candidateDocId, ws, pid]
    );
    if (doc) documentId = Number(doc.id);
  }

  const metaMap = routineMetaMap();
  const meta = metaMap.get(existing.routine_key);
  const title = note.split('\n')[0].trim().slice(0, 160) || existing.title.slice(0, 160);
  const description = [
    `From Routine ${meta?.routine_id ? `${meta.routine_id} · ` : ''}${meta?.name || existing.routine_key}`,
    `Finding #${fid} (${existing.check_key}): ${existing.title}`,
    '',
    `Owner action: ${note}`,
  ].join('\n');
  const prio = ['low', 'normal', 'high'].includes(String(priority)) ? String(priority) : 'normal';
  const dueAt = parseDueAt(dueDate);
  const finalStatus = ['acked', 'done'].includes(String(markStatus)) ? String(markStatus) : 'done';

  const ins = await q(
    `INSERT INTO crm_tasks (workspace_id, project_id, contact_id, job_id, document_id, title, description, priority, due_at, assignee_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [ws, pid, contactId, jobId, documentId, title, description, prio, dueAt, assigneeId ? Number(assigneeId) : null, userId ? Number(userId) : null]
  );
  const taskId = Number(ins.insertId);

  await q(
    `UPDATE va_routine_findings
     SET task_id = ?, reply_note = ?, status = ?, acked_at = CURRENT_TIMESTAMP(3), acked_by_user_id = ?
     WHERE id = ? AND workspace_id = ? AND project_id = ?`,
    [taskId, note, finalStatus, userId ? Number(userId) : null, fid, ws, pid]
  );
  const updatedFinding = await one('SELECT * FROM va_routine_findings WHERE id = ? AND workspace_id = ? AND project_id = ?', [fid, ws, pid]);
  const taskRow = await one('SELECT id, title, priority, due_at, contact_id, job_id, document_id, board_status FROM crm_tasks WHERE id = ? AND workspace_id = ? AND project_id = ?', [taskId, ws, pid]);

  await logInboxAction(ws, pid, {
    actor: actor || { kind: 'session', user_id: userId ? Number(userId) : null },
    action: 'reply_task',
    summary: `Converted routine finding #${fid} into CRM task #${taskId}: ${title}`,
    verifiedIds: [`crm_tasks:${taskId}`, `va_routine_findings:${fid}`],
  });

  return {
    finding: shapeFinding(updatedFinding, metaMap),
    task: {
      id: Number(taskRow.id),
      title: taskRow.title,
      priority: taskRow.priority,
      due_at: taskRow.due_at || null,
      contact_id: taskRow.contact_id == null ? null : Number(taskRow.contact_id),
      job_id: taskRow.job_id == null ? null : Number(taskRow.job_id),
      document_id: taskRow.document_id == null ? null : Number(taskRow.document_id),
      board_status: taskRow.board_status,
    },
  };
}

export async function preflightRoutine(workspaceId, projectId, idOrKey) {
  const { ws, pid } = await assertProjectInWorkspace(workspaceId, projectId);
  const metaMap = routineMetaMap();
  let routine = null;
  for (const r of metaMap.values()) {
    if (r.key === idOrKey || r.routine_id === idOrKey) { routine = r; break; }
  }
  if (!routine) throw err('not_found', `Unknown routine '${idOrKey}'.`, 404);

  const enabledApps = await appsFor(ws);
  const reqApps = ROUTINE_REQUIRED_APPS[routine.key] || [];
  const checks = [];

  const flagOn = routine.key === SHIFT_REVIEW_ROUTINE.key ? !!config.harness?.sops : routinesInboxEnabled();
  checks.push({
    key: 'flag',
    ok: flagOn,
    severity: flagOn ? 'ok' : 'blocked',
    detail: flagOn ? `${routine.flag} is enabled` : `${routine.flag} is disabled on this server`,
  });

  const missingApps = reqApps.filter((a) => !enabledApps.has(a));
  checks.push({
    key: 'apps',
    ok: missingApps.length === 0,
    severity: missingApps.length === 0 ? 'ok' : 'blocked',
    detail: missingApps.length === 0
      ? (reqApps.length ? `Required apps enabled (${reqApps.join(', ')})` : 'No extra app entitlements required')
      : `Missing workspace app(s): ${missingApps.join(', ')}`,
  });

  let installed = routine.kind === 'scan';
  if (routine.kind === 'flow') {
    const flowsOn = !!config.flows?.enabled || process.env.RANKHUB_FLOWS === '1';
    const tplKey = routine.blueprint?.template_key || routine.key;
    const wf = flowsOn
      ? await one(
        'SELECT id, status FROM va_flow_workflows WHERE workspace_id = ? AND project_id = ? AND (name LIKE ? OR description LIKE ?) ORDER BY id DESC LIMIT 1',
        [ws, pid, `%${routine.routine_id || routine.name}%`, `%${tplKey}%`]
      ).catch(() => null)
      : null;
    installed = !!wf;
    checks.push({
      key: 'flow_blueprint',
      ok: flowsOn,
      severity: flowsOn ? (wf ? 'ok' : 'warn') : 'blocked',
      detail: !flowsOn
        ? 'RANKHUB_FLOWS is disabled'
        : wf
          ? `Installed workflow #${wf.id} (${wf.status})`
          : 'Blueprint ready to install in Flows (draft-only until published)',
    });
  } else if (routine.key === SHIFT_REVIEW_ROUTINE.key) {
    const worklogOn = worklogEnabled();
    checks.push({
      key: 'worklog_source',
      ok: worklogOn,
      severity: worklogOn ? 'ok' : 'warn',
      detail: worklogOn ? 'Work log enabled for pattern distillation' : 'HARNESS_WORKLOG is off — no work-log actions are being recorded to distil',
    });
  } else {
    checks.push({
      key: 'scanner',
      ok: Boolean(ROUTINE_SCANNERS[routine.key]),
      severity: ROUTINE_SCANNERS[routine.key] ? 'ok' : 'blocked',
      detail: ROUTINE_SCANNERS[routine.key] ? `Read-only scanner ready (${routine.cadence})` : 'Scanner handler not registered',
    });
  }

  const hasBlocker = checks.some((c) => c.severity === 'blocked');
  const hasWarn = checks.some((c) => c.severity === 'warn');
  return {
    key: routine.key,
    routine_id: routine.routine_id || null,
    name: routine.name,
    kind: routine.kind,
    cadence: routine.cadence,
    installed,
    ready: !hasBlocker,
    status: hasBlocker ? 'blocked' : hasWarn ? 'warn' : 'ready',
    checks,
  };
}

export async function preflightAllRoutines(workspaceId, projectId) {
  const { ws, pid } = await assertProjectInWorkspace(workspaceId, projectId);
  const keys = ROUTINE_CATALOG.map((r) => r.key);
  if (config.harness?.sops) keys.push(SHIFT_REVIEW_ROUTINE.key);
  const routines = [];
  for (const k of keys) {
    routines.push(await preflightRoutine(ws, pid, k));
  }
  const summary = {
    total: routines.length,
    ready: routines.filter((r) => r.status === 'ready').length,
    warn: routines.filter((r) => r.status === 'warn').length,
    blocked: routines.filter((r) => r.status === 'blocked').length,
  };
  return { summary, routines };
}

export async function runProjectRoutineSweep(workspaceId, projectId, { routineKey = null, cadence = null, actor = null } = {}) {
  if (!routinesInboxEnabled()) throw err('routines_disabled', 'Standing routines are not enabled (FLOWS_ROUTINES).', 404);
  const { ws, pid } = await assertProjectInWorkspace(workspaceId, projectId);
  const pool = getPool();
  const enabledApps = await appsFor(ws);

  let keys;
  if (routineKey) {
    const r = ROUTINE_CATALOG.find((x) => x.key === routineKey || x.routine_id === routineKey);
    if (!r || r.kind !== 'scan') throw err('not_found', `No scan routine '${routineKey}'.`, 404);
    // Flag-gated routines (R-102 / FLOWS_RSI_SEO_AEO, default OFF) do not
    // exist for callers while their flag is off — direct key or sweep.
    if (r.flag === RSI_FLAG && !isRsiSeoAeoEnabled(process.env)) throw err('not_found', `No scan routine '${routineKey}'.`, 404);
    keys = [r.key];
  } else {
    keys = ROUTINE_CATALOG
      .filter((r) => r.kind === 'scan')
      .filter((r) => r.flag !== RSI_FLAG || isRsiSeoAeoEnabled(process.env))
      .filter((r) => !cadence || String(r.cadence).toLowerCase().startsWith(String(cadence).toLowerCase()))
      .filter((r) => (ROUTINE_REQUIRED_APPS[r.key] || []).every((a) => enabledApps.has(a)))
      .map((r) => r.key);
  }

  const results = [];
  let recorded = 0;
  let resolved = 0;
  for (const key of keys) {
    const out = await runRoutineScan(pool, { workspaceId: ws, projectId: pid }, key);
    recorded += Number(out.recorded || 0);
    resolved += Number(out.resolved || 0);
    results.push(out);
  }

  await logInboxAction(ws, pid, {
    actor: actor || { kind: 'routine' },
    action: 'scan',
    summary: `Routine scan sweep (${keys.length} routine(s)): ${recorded} finding(s) recorded, ${resolved} resolved`,
    verifiedIds: [`va_routine_findings:project:${pid}`],
  });

  return { ran: results.length, recorded, resolved, results };
}

export async function flowsRoutineScanHandler(job = {}) {
  if (!routinesInboxEnabled()) return { done: true, result: { skipped: 'flag_off' } };
  const payload = parseJson(job?.payload) || job?.payload || {};
  const includeWeekly = payload.includeWeekly === true || new Date().getUTCDay() === 1;
  const projects = await q('SELECT id AS project_id, workspace_id FROM projects WHERE workspace_id > 0 ORDER BY id LIMIT 500').catch(() => []);
  let scansRan = 0;
  let recorded = 0;
  let resolved = 0;
  for (const p of projects) {
    const daily = await runProjectRoutineSweep(Number(p.workspace_id), Number(p.project_id), {
      cadence: 'daily',
      actor: { kind: 'scheduler', routine: 'flows_routine_scan' },
    }).catch(() => null);
    if (daily) {
      scansRan += daily.ran;
      recorded += daily.recorded;
      resolved += daily.resolved;
    }
    if (includeWeekly) {
      const weekly = await runProjectRoutineSweep(Number(p.workspace_id), Number(p.project_id), {
        cadence: 'weekly',
        actor: { kind: 'scheduler', routine: 'flows_routine_scan' },
      }).catch(() => null);
      if (weekly) {
        scansRan += weekly.ran;
        recorded += weekly.recorded;
        resolved += weekly.resolved;
      }
    }
  }
  return { done: true, result: { projects: projects.length, scans_ran: scansRan, recorded, resolved } };
}
registerJob('flows_routine_scan', flowsRoutineScanHandler);

export async function ensureRoutineScanJobs() {
  if (!routinesInboxEnabled()) return false;
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const key = `flows_routine_scan:${day}`;
  const includeWeekly = now.getUTCDay() === 1;
  const dedupeKey = crypto.createHash('sha256').update(JSON.stringify(['flows_routine_scan', null, { key, includeWeekly }])).digest('hex');
  if (await one('SELECT id FROM jobs WHERE workspace_id IS NULL AND dedupe_key = ? LIMIT 1', [dedupeKey])) return false;
  await enqueue('flows_routine_scan', { key, includeWeekly }, { dedupe: true }).catch(() => {});
  return true;
}
