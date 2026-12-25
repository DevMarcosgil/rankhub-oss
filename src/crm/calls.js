// Custom call dispositions + a manual call log (GHL-372). Nothing is dialled: a person logs a call they made or took,
// picks an outcome label the workspace defined ("Left voicemail", "Booked estimate"), and the report counts by label.
// Same contract as depth.js: every function takes a scope { workspaceId, projectId, userId } from the session.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { colorKey } from './field-rules.js';
import { emitEvent } from './events.js'; // wave 2 lane 9: the Call Details trigger

export const DIRECTIONS = ['outbound', 'inbound'];
const RANGES = { '7d': 7, '30d': 30, '90d': 90, '1y': 365 };
const DEFAULT_LABELS = ['Answered', 'Left voicemail', 'No answer', 'Wrong number', 'Booked estimate'];

export async function listDispositions(scope, { includeArchived = false } = {}) {
  return q(`SELECT d.*, (SELECT COUNT(*) FROM crm_call_logs l WHERE l.workspace_id=d.workspace_id AND l.disposition_id=d.id) AS calls
    FROM crm_call_dispositions d WHERE d.workspace_id=? AND d.project_id=? ${includeArchived ? '' : 'AND d.archived_at IS NULL'} ORDER BY d.position, d.id`, [scope.workspaceId, scope.projectId]);
}
// A workspace starts with a few common labels it can rename, recolor or archive; created once, on first use.
export async function ensureDefaults(scope) {
  const n = Number((await one('SELECT COUNT(*) AS n FROM crm_call_dispositions WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
  if (n) return;
  for (const [i, label] of DEFAULT_LABELS.entries()) await q('INSERT IGNORE INTO crm_call_dispositions (workspace_id, project_id, label, color, position) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, label, 'gray', i]);
}
export async function createDisposition(scope, input) {
  const label = str(input.label, { max: 60, min: 1, label: 'Outcome label' });
  const color = colorKey(input.color, 'gray');
  return tx(async db => {
    if (await db.get('SELECT id FROM crm_call_dispositions WHERE project_id=? AND label=?', [scope.projectId, label])) fail(409, 'An outcome with that name already exists');
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_call_dispositions WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= 50) fail(409, 'Use up to 50 call outcomes');
    const r = await db.run('INSERT INTO crm_call_dispositions (workspace_id, project_id, label, color, position) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, label, color, n]);
    await activity(db, scope, 'call_disposition.created', r.insertId, label);
    return { id: r.insertId };
  });
}
export async function updateDisposition(scope, input) {
  return tx(async db => {
    const d = await db.get('SELECT * FROM crm_call_dispositions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.disposition_id, 'Outcome'), scope.workspaceId, scope.projectId]);
    if (!d) fail(404, 'Outcome not found');
    const label = input.label === undefined ? d.label : str(input.label, { max: 60, min: 1, label: 'Outcome label' });
    if (label !== d.label && await db.get('SELECT id FROM crm_call_dispositions WHERE project_id=? AND label=? AND id<>?', [scope.projectId, label, d.id])) fail(409, 'An outcome with that name already exists');
    const color = input.color === undefined ? d.color : colorKey(input.color, 'gray');
    const archived = input.archived === undefined ? d.archived_at : (['1', 'true', 'on', true, 1].includes(input.archived) ? new Date() : null);
    await db.run('UPDATE crm_call_dispositions SET label=?, color=?, archived_at=? WHERE id=? AND workspace_id=?', [label, color, archived, d.id, scope.workspaceId]);
    await activity(db, scope, 'call_disposition.updated', d.id, label);
    return { id: Number(d.id) };
  });
}

// Log one call for a contact. disposition_id must be an active outcome of this project; the contact must be too.
export async function logCall(scope, input) {
  const direction = DIRECTIONS.includes(input.direction) ? input.direction : 'outbound';
  const minutes = input.duration_minutes === undefined || input.duration_minutes === '' ? 0 : Number(input.duration_minutes);
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 600) fail(400, 'Call length is 0 to 600 minutes');
  const note = str(input.note, { max: 1000, label: 'Note' });
  let calledAt = new Date();
  if (input.called_at) { calledAt = new Date(input.called_at); if (Number.isNaN(calledAt.getTime()) || calledAt.getTime() > Date.now() + 86400000) fail(400, 'Call time is not valid'); }
  return tx(async db => {
    const c = await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    let dispId = null;
    if (input.disposition_id !== undefined && input.disposition_id !== '' && input.disposition_id !== null) {
      const d = await db.get('SELECT id FROM crm_call_dispositions WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.disposition_id, 'Outcome'), scope.workspaceId, scope.projectId]);
      if (!d) fail(404, 'Outcome not found');
      dispId = d.id;
    }
    // GHL-256 (W10.5): an idempotency key makes a repeat return the first call without a second event or enrolment.
    const idemKey = input.idempotency_key ? str(input.idempotency_key, { max: 64, label: 'Idempotency key' }) : '';
    if (idemKey) {
      const ins = await db.run('INSERT IGNORE INTO crm_call_log_keys (workspace_id, project_id, idem_key, call_log_id) VALUES (?,?,?,NULL)', [scope.workspaceId, scope.projectId, idemKey]);
      if (!ins.affectedRows) {
        const prev = await db.get('SELECT call_log_id FROM crm_call_log_keys WHERE workspace_id=? AND project_id=? AND idem_key=?', [scope.workspaceId, scope.projectId, idemKey]);
        if (prev?.call_log_id) return { id: Number(prev.call_log_id), replayed: true };
        fail(409, 'That call is still being logged. Retry in a moment.');
      }
    }
    // F1/B18: a call can be linked to one of the contact's jobs.
    let jobId = null;
    if (input.job_id !== undefined && input.job_id !== '' && input.job_id !== null) {
      const j = await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND contact_id=? AND deleted_at IS NULL', [idOf(input.job_id, 'Job'), scope.workspaceId, scope.projectId, c.id]);
      if (!j) fail(404, 'Job not found for this contact');
      jobId = j.id;
    }
    let oppId = null;
    if (input.opportunity_id) {
      const o = await db.get('SELECT id FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=? AND contact_id=?', [idOf(input.opportunity_id, 'Opportunity'), scope.workspaceId, scope.projectId, c.id]);
      if (!o) fail(404, 'Opportunity not found');
      oppId = o.id;
    }
    const r = await db.run('INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, opportunity_id, disposition_id, direction, duration_sec, note, called_at, logged_by, job_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, c.id, oppId, dispId, direction, Math.round(minutes * 60), note, calledAt, scope.userId ?? null, jobId]);
    if (idemKey) await db.run('UPDATE crm_call_log_keys SET call_log_id=? WHERE workspace_id=? AND project_id=? AND idem_key=?', [r.insertId, scope.workspaceId, scope.projectId, idemKey]);
    await activity(db, scope, 'call.logged', r.insertId, `${direction} call with ${c.name}`);
    const label = dispId ? (await db.get('SELECT label FROM crm_call_dispositions WHERE id=? AND workspace_id=?', [dispId, scope.workspaceId]))?.label || '' : '';
    await emitEvent(db, scope, 'call_details', c.id, { direction, status: 'completed', outcome: label, duration_sec: Math.round(minutes * 60) }); // wave 2 lane 9: the Call Details trigger
    return { id: r.insertId };
  });
}

export function filtersOf(f = {}) {
  const out = { range: RANGES[f.range] ? f.range : '30d', direction: DIRECTIONS.includes(f.direction) ? f.direction : '' };
  out.disposition = f.disposition === 'none' ? 'none' : (/^\d+$/.test(String(f.disposition || '')) ? String(f.disposition) : '');
  return out;
}
function whereOf(scope, f) {
  let where = 'l.workspace_id=? AND l.project_id=? AND l.called_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)';
  const args = [scope.workspaceId, scope.projectId, RANGES[f.range]];
  if (f.direction) { where += ' AND l.direction=?'; args.push(f.direction); }
  if (f.disposition === 'none') where += ' AND l.disposition_id IS NULL';
  else if (f.disposition) { where += ' AND l.disposition_id=?'; args.push(Number(f.disposition)); }
  return { where, args };
}
// The call report: rows (newest first) and a count per outcome, filtered by range, direction and outcome.
export async function callReport(scope, filters = {}, { limit = 200 } = {}) {
  const f = filtersOf(filters); const { where, args } = whereOf(scope, f);
  const calls = await q(`SELECT l.id, l.contact_id, l.direction, l.duration_sec, l.note, l.called_at, l.disposition_id, l.job_id, j.job_code AS job_code, d.label AS disposition, d.color AS disposition_color, c.name AS contact_name, u.name AS logged_by_name
    FROM crm_call_logs l JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id
    LEFT JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id
    LEFT JOIN crm_call_dispositions d ON d.id=l.disposition_id AND d.workspace_id=l.workspace_id
    LEFT JOIN users u ON u.id=l.logged_by AND u.workspace_id=l.workspace_id
    WHERE ${where} AND c.deleted_at IS NULL ORDER BY l.called_at DESC, l.id DESC LIMIT ?`, [...args, Math.max(1, Math.min(1000, Number(limit) || 200))]);
  const byOutcome = await q(`SELECT l.disposition_id, COALESCE(d.label, 'No outcome') AS label, COUNT(*) AS calls, COALESCE(SUM(l.duration_sec),0) AS seconds
    FROM crm_call_logs l JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id
    LEFT JOIN crm_call_dispositions d ON d.id=l.disposition_id AND d.workspace_id=l.workspace_id
    WHERE ${where} AND c.deleted_at IS NULL GROUP BY l.disposition_id, d.label ORDER BY calls DESC, label`, args);
  return { filters: f, calls, byOutcome: byOutcome.map(r => ({ ...r, calls: Number(r.calls), seconds: Number(r.seconds) })), total: byOutcome.reduce((a, r) => a + Number(r.calls), 0) };
}
// F1/B18: the calls linked to one job, newest first — the job page's half of the link.
export async function jobCalls(scope, jobId, limit = 20) {
  return q(`SELECT l.id, l.direction, l.duration_sec, l.note, l.called_at, l.contact_id, c.name AS contact_name, d.label AS disposition, d.color AS disposition_color
    FROM crm_call_logs l JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id
    LEFT JOIN crm_call_dispositions d ON d.id=l.disposition_id AND d.workspace_id=l.workspace_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.job_id=? ORDER BY l.called_at DESC, l.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Number(jobId), limit]);
}
export async function contactCalls(scope, contactId, limit = 20) {
  return q(`SELECT l.id, l.direction, l.duration_sec, l.note, l.called_at, l.job_id, j.job_code AS job_code, d.label AS disposition, d.color AS disposition_color
    FROM crm_call_logs l LEFT JOIN crm_call_dispositions d ON d.id=l.disposition_id AND d.workspace_id=l.workspace_id
    LEFT JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.contact_id=? ORDER BY l.called_at DESC, l.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Number(contactId), limit]);
}
