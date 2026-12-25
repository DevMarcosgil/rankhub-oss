// src/crm/bulk-ids.js — strict parsing for bulk id lists (Tasks bugfix, 2026-12-19).
// A bulk action must never run, and must never be QUEUED for owner approval, with an
// id list that contains nulls or garbage: approval #189 was stored holding
// ids [null, null] because the only ids handling lived inside the bulk engine at
// execution time (behind the approval) and silently filtered bad entries out.
// Every layer that touches a bulk id list — the MCP mapper, the API dispatch
// (before the policy gateway queues), and the engine itself — validates with
// inspectBulkIds and rejects the whole call when any entry is not a positive
// integer. No imports: safe for pure tests and for the MCP tool map.
export function inspectBulkIds(v) {
  const a = Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(',');
  if (!a.length) return { error: 'empty' };
  const out = [];
  for (const x of a) {
    if (x == null || typeof x === 'boolean' || typeof x === 'object') return { error: 'invalid' };
    if (typeof x === 'string' && x.trim() === '') return { error: 'invalid' };
    const n = Number(x);
    if (!Number.isSafeInteger(n) || n <= 0) return { error: 'invalid' };
    out.push(n);
  }
  return { ids: [...new Set(out)] };
}
export const bulkIdsValid = (v) => !!inspectBulkIds(v).ids;
export const coerceBulkIds = (v) => inspectBulkIds(v).ids || null;
