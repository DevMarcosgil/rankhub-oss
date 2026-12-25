// src/field/work-order-list.js - Roofr walk lane L4 (RX-w4-34, 35, 36, 49): the team-wide work orders table. Pure helpers (search, sort,
// the "Viewed" mark, the per-order activity filter over the Job Log) plus the one query for a work order's own activity. No sends.
import { q } from '../db.js';
import { idOf } from '../crm/store.js';

export const SORT_KEYS = ['status', 'order', 'address', 'customer', 'lead', 'created', 'install'];
// "created:desc" -> { key, dir }; anything else is the default, newest first.
export function parseSort(v) {
  const [k, d] = String(v ?? '').split(':');
  return SORT_KEYS.includes(k) ? { key: k, dir: d === 'asc' ? 'asc' : 'desc' } : { key: 'created', dir: 'desc' };
}
const text = (r) => [String(r.id), `#${r.id}`, r.title, r.job_code, r.address, r.customer_name, r.crew_name, r.crew_lead && r.crew_lead.name].filter(Boolean).join(' ').toLowerCase();
export function searchRows(rows, term) {
  const words = String(term ?? '').toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 6);
  return words.length ? rows.filter((r) => words.every((w) => text(r).includes(w))) : rows;
}
const val = {
  status: (r) => r.status_label || r.status || '', order: (r) => Number(r.id), address: (r) => String(r.address || '').toLowerCase(), customer: (r) => String(r.customer_name || '').toLowerCase(),
  lead: (r) => String((r.crew_lead && r.crew_lead.name) || r.crew_name || '').toLowerCase(), created: (r) => (r.created_at ? new Date(r.created_at).getTime() : 0),
  install: (r) => (r.scheduled_start ? new Date(r.scheduled_start).getTime() : null),
};
// Stable. A row with no install date goes last whichever way the column sorts.
export function sortRows(rows, { key, dir } = parseSort()) {
  const f = val[key] || val.created; const sign = dir === 'asc' ? 1 : -1;
  const none = (v) => v == null;
  return rows.map((r, i) => ({ r, i, v: f(r) })).sort((a, b) => {
    if (none(a.v)) return none(b.v) ? a.i - b.i : 1;
    if (none(b.v)) return -1;
    return (a.v < b.v ? -sign : a.v > b.v ? sign : 0) || a.i - b.i;
  }).map((x) => x.r);
}
// Legacy Sent rows with an open timestamp retain their secondary mark until the next crew-link visit repairs their status.
export const viewedMark = (w) => (w.status === 'dispatched' && w.viewed_at ? 'Viewed' : '');
// Job Log lines of work order #id: every line the work order code writes starts "Work order #<id> " (the trailing space keeps #1 from matching #12).
export const activityLike = (id) => `Work order #${Number(id)} %`;
export async function activityFor(scope, workOrderId, jobId, limit = 50) {
  const id = idOf(workOrderId, 'Work order');
  return (await q(`SELECT id, said, created_at FROM field_log WHERE workspace_id=? AND project_id=? AND job_id=? AND kind='work_order' AND said LIKE ? ORDER BY id DESC LIMIT ${Math.max(1, Math.min(200, Number(limit) || 50))}`,
    [scope.workspaceId, scope.projectId, idOf(jobId, 'Job'), activityLike(id)])).map((r) => ({ id: Number(r.id), said: r.said, at: r.created_at }));
}
