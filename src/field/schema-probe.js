// src/field/schema-probe.js — jn105: tolerate peer migrations that may not be on this database yet.
// field_jobs.deleted_at (095, trash) is probed once per process and cached: a column never disappears at runtime.
// field_dispatch (099) is probed per request (hasTable with fresh: true) so it is picked up the moment it lands.
import { one } from '../db.js';

const cols = new Map();
export async function hasColumn(table, column) {
  const k = `${table}.${column}`;
  if (!cols.has(k)) {
    const r = await one('SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=? AND column_name=?', [table, column]);
    cols.set(k, Number(r?.n) > 0);
  }
  return cols.get(k);
}
export async function hasTable(table) {
  const r = await one('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [table]);
  return Number(r?.n) > 0;
}
// " AND j.deleted_at IS NULL" when the trash column exists, else ''. Every job query in batch 105 appends it.
export async function notTrashed(alias = 'j') {
  return (await hasColumn('field_jobs', 'deleted_at')) ? ` AND ${alias ? `${alias}.` : ''}deleted_at IS NULL` : '';
}
// Tests only: forget cached probes after a schema change.
export function resetProbes() { cols.clear(); }
