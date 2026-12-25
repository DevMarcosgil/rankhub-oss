// Status watch (Roofr lane J, 2026-10-30): triggers for things whose own modules raise no workflow event.
// Work orders, material orders, change orders, invoice statuses, a job's owner, its crew and its tags are written in
// modules a workflow never hears from, so the hourly time-trigger pass (src/crm/time-triggers.js) reads them here,
// compares each with the value it saw last time (crm_status_watch) and raises one event per change. The first sight of an
// object only records a baseline: publishing a workflow never fires for everything that already exists. Latency is up to
// an hour. Nothing here sends anything; the event enrolls a workflow like any other.
import { q } from '../db.js';
import { tx } from './store.js';
import { emitEvent } from './events.js';
import { notTrashed } from '../field/boards.js';

const LIMIT = 3000;
const live = (alias) => `${alias}.archived_at IS NULL AND ${alias}.merged_into_id IS NULL`;
// The joined names of one role on a job, falling back to the old text column.
const peopleOf = (role, fallback) => `COALESCE(NULLIF((SELECT GROUP_CONCAT(p.name ORDER BY p.position, p.id SEPARATOR ', ') FROM field_job_people p WHERE p.job_id=j.id AND p.workspace_id=j.workspace_id AND p.role='${role}'), ''), ${fallback})`;

// trigger key -> what to read. `sql` returns [{ id, contact_id, job_id, value, ... }]; `payload` shapes the event.
export const WATCHES = {
  'work_order.status': { label: 'Work order status changed', kind: 'work_order', filters: ['status'],
    sql: async () => `SELECT w.id, j.contact_id, w.job_id, w.status AS value, w.title FROM field_work_orders w JOIN field_jobs j ON j.id=w.job_id AND j.workspace_id=w.workspace_id${await notTrashed('j')}
      WHERE w.workspace_id=? AND w.project_id=? ORDER BY w.updated_at DESC LIMIT ${LIMIT}`,
    payload: (r, from) => ({ work_order_id: Number(r.id), job_id: Number(r.job_id), status: r.value, from, title: r.title }) },
  'material_order.status': { label: 'Material order status changed', kind: 'material_order', filters: ['status'],
    sql: async () => `SELECT m.id, j.contact_id, m.job_id, m.status AS value FROM field_material_orders m JOIN field_jobs j ON j.id=m.job_id AND j.workspace_id=m.workspace_id${await notTrashed('j')}
      WHERE m.workspace_id=? AND m.project_id=? ORDER BY m.updated_at DESC LIMIT ${LIMIT}`,
    payload: (r, from) => ({ material_order_id: Number(r.id), job_id: Number(r.job_id), status: r.value, from }) },
  'change_order.status': { label: 'Change order status changed', kind: 'change_order', filters: ['status'],
    sql: async () => `SELECT c.id, j.contact_id, p.job_id, c.status AS value, c.delta_cents FROM field_change_orders c JOIN field_proposals p ON p.id=c.proposal_id AND p.workspace_id=c.workspace_id
      JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id${await notTrashed('j')} WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.id DESC LIMIT ${LIMIT}`,
    payload: (r, from) => ({ change_order_id: Number(r.id), job_id: Number(r.job_id), status: r.value, from, delta_cents: Number(r.delta_cents) }) },
  'invoice.status': { label: 'Invoice status changed', kind: 'invoice', filters: ['status'],
    sql: async () => `SELECT d.id, d.contact_id, d.field_job_id AS job_id, d.status AS value, d.number FROM crm_documents d
      WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' ORDER BY d.id DESC LIMIT ${LIMIT}`,
    payload: (r, from) => ({ document_id: Number(r.id), job_id: r.job_id == null ? null : Number(r.job_id), status: r.value, from, number: r.number }) },
  'job.owner_changed': { label: 'Job owner changed', kind: 'job_owner', filters: ['owner_contains'],
    sql: async () => `SELECT j.id, j.contact_id, j.id AS job_id, ${peopleOf('sales_rep', 'j.sales_rep')} AS value FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND ${live('j')}${await notTrashed('j')} ORDER BY j.id DESC LIMIT ${LIMIT}`,
    payload: (r, from) => ({ job_id: Number(r.job_id), owner: r.value, from }) },
  'job.assignee_changed': { label: 'Job crew or assignees changed', kind: 'job_assignees', filters: ['assignees_contains'],
    sql: async () => `SELECT j.id, j.contact_id, j.id AS job_id, ${peopleOf('crew', 'j.crew')} AS value FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND ${live('j')}${await notTrashed('j')} ORDER BY j.id DESC LIMIT ${LIMIT}`,
    payload: (r, from) => ({ job_id: Number(r.job_id), assignees: r.value, from }) },
  'job.tags_changed': { label: 'Job tags changed', kind: 'job_tags', filters: ['tags_contains'],
    sql: async () => `SELECT j.id, j.contact_id, j.id AS job_id, COALESCE((SELECT GROUP_CONCAT(l.name ORDER BY l.name SEPARATOR ', ') FROM field_job_label_links k JOIN field_job_labels l ON l.id=k.label_id WHERE k.job_id=j.id), '') AS value
      FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND ${live('j')}${await notTrashed('j')} ORDER BY j.id DESC LIMIT ${LIMIT}`,
    payload: (r, from) => ({ job_id: Number(r.job_id), tags: r.value, from }) },
};
export const WATCH_TRIGGERS = Object.keys(WATCHES);

// Pure: which rows moved since the last scan. `seen` maps object id -> last value. A row never seen before is a baseline
// (returned in `baseline`), not a change; a row whose value is the same is ignored.
export function diffWatch(seen, rows) {
  const changes = []; const baseline = [];
  for (const r of rows) {
    const id = Number(r.id); const value = String(r.value ?? '').slice(0, 500);
    if (!seen.has(id)) baseline.push({ ...r, value });
    else if (seen.get(id) !== value) changes.push({ ...r, value, from: seen.get(id) });
  }
  return { changes, baseline };
}

async function scanOne(scope, trigger) {
  const w = WATCHES[trigger];
  const rows = await q(await w.sql(), [scope.workspaceId, scope.projectId]);
  if (!rows.length) return 0;
  const prev = await q('SELECT object_id, last_value FROM crm_status_watch WHERE project_id=? AND kind=? AND object_id IN (?)', [scope.projectId, w.kind, rows.map((r) => Number(r.id))]);
  const { changes, baseline } = diffWatch(new Map(prev.map((p) => [Number(p.object_id), p.last_value])), rows);
  if (!changes.length && !baseline.length) return 0;
  return tx(async (db) => {
    let n = 0;
    for (const r of baseline) await db.run('INSERT IGNORE INTO crm_status_watch (workspace_id, project_id, kind, object_id, last_value) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, w.kind, Number(r.id), r.value]);
    for (const r of changes) {
      await db.run('UPDATE crm_status_watch SET last_value=?, checked_at=CURRENT_TIMESTAMP(3) WHERE project_id=? AND kind=? AND object_id=?', [r.value, scope.projectId, w.kind, Number(r.id)]);
      if (r.contact_id == null && r.job_id == null) continue;
      if (await emitEvent(db, scope, trigger, { contactId: r.contact_id ?? null, jobId: r.job_id ?? null }, w.payload(r, r.from))) n++;
    }
    return n;
  });
}

// One pass over every project with a published workflow on a watched trigger. Returns { scanned, emitted }.
export async function runStatusWatch() {
  const flows = await q(`SELECT DISTINCT workspace_id, project_id, trigger_type FROM crm_workflows WHERE status='published' AND trigger_type IN (${WATCH_TRIGGERS.map(() => '?').join(',')})`, WATCH_TRIGGERS);
  const out = { scanned: 0, emitted: 0 };
  for (const f of flows) {
    out.scanned++;
    out.emitted += await scanOne({ workspaceId: f.workspace_id, projectId: f.project_id, userId: null }, f.trigger_type);
  }
  return out;
}
