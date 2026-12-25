// Agency sub-account list as CSV (GHL parity W7.2, D-A5-069). Reads the same rows as the Sub-accounts tab: listSubAccounts
// only returns children of this agency (parent_workspace_id), so one agency never sees another's list. Counts and plan
// names only, no contact or message data. A name filter is optional. Every cell goes through the shared formula guard.
import { toCsv } from '../util/csv.js';
import { listSubAccounts } from './core.js';

export const SUB_EXPORT_COLUMNS = [
  { key: 'id', label: 'ID' }, { key: 'name', label: 'Account' }, { key: 'plan', label: 'Plan' },
  { key: 'subscription', label: 'Subscription status' }, { key: 'users', label: 'Users' }, { key: 'created', label: 'Created' },
];

// Case-insensitive "name contains". An empty filter keeps every row.
export function filterSubs(rows, { name = '' } = {}) {
  const needle = String(name || '').trim().toLowerCase();
  return needle ? rows.filter((r) => String(r.name || '').toLowerCase().includes(needle)) : rows;
}

const day = (v) => { if (!v) return ''; const d = v instanceof Date ? v : new Date(v); return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10); };

// Pure: the export rows for the list rows the loader returns.
export function subAccountRows(rows) {
  return rows.map((s) => ({ id: Number(s.id), name: String(s.name || ''), plan: s.plan_name || 'No plan', subscription: s.saas_status || 'none', users: Number(s.users) || 0, created: day(s.created_at) }));
}

export async function exportSubAccountsCsv(agencyId, opts = {}) {
  const rows = filterSubs(await listSubAccounts(agencyId), opts);
  return toCsv(SUB_EXPORT_COLUMNS, subAccountRows(rows));
}
