// Call report (GHL parity wave 2, lane 18; GHL-371, REA-027): the calls people logged (src/crm/calls.js) counted by direction,
// outcome and caller, with the list and a CSV download. RankHub has no phone system connected, so there are no recordings and
// no missed-call detection: the report counts exactly the calls that were logged, and says so. Reads only this project's rows.
import { q } from '../db.js';
import { fail } from './store.js';
import { formulaSafe } from '../util/csv.js';
import { paginate } from './ads-rules.js';

export const RANGES = { '7d': 7, '30d': 30, '90d': 90, '1y': 365 };
export const COLUMNS = [['when', 'When'], ['contact', 'Contact'], ['phone', 'Phone'], ['direction', 'Direction'], ['outcome', 'Outcome'], ['minutes', 'Minutes'], ['note', 'Note'], ['logged_by', 'Logged by']];
export const DEFAULT_COLUMNS = ['when', 'contact', 'phone', 'direction', 'outcome', 'minutes'];
export function pickColumns(v) {
  const want = (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const keys = COLUMNS.map(([k]) => k);
  const out = want.filter((k, i) => keys.includes(k) && want.indexOf(k) === i);
  return out.length ? out : DEFAULT_COLUMNS.slice();
}
const rangeKey = (v) => (RANGES[v] ? v : '30d');

async function load(scope, { range, direction, disposition_id }) {
  const key = rangeKey(range);
  const args = [scope.workspaceId, scope.projectId, new Date(Date.now() - RANGES[key] * 86400000)];
  let where = 'l.workspace_id=? AND l.project_id=? AND l.called_at>=?';
  if (['inbound', 'outbound'].includes(direction)) { where += ' AND l.direction=?'; args.push(direction); }
  if (disposition_id === 'none') where += ' AND l.disposition_id IS NULL';
  else if (disposition_id) {
    const id = Number(disposition_id);
    if (!Number.isSafeInteger(id) || id <= 0) fail(400, 'Choose a call outcome from the list');
    where += ' AND l.disposition_id=?'; args.push(id);
  }
  const rows = await q(`SELECT l.id, l.called_at, l.direction, l.duration_sec, l.note, l.disposition_id, d.label AS outcome, c.id AS contact_id, c.name AS contact, c.phone, u.email AS logged_by
    FROM crm_call_logs l JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id
    LEFT JOIN crm_call_dispositions d ON d.id=l.disposition_id AND d.workspace_id=l.workspace_id LEFT JOIN users u ON u.id=l.logged_by AND u.workspace_id=l.workspace_id
    WHERE ${where} ORDER BY l.called_at DESC, l.id DESC LIMIT 5000`, args);
  return { key, rows };
}
export async function callReport(scope, opts = {}) {
  const { key, rows } = await load(scope, opts);
  const sum = (list) => list.reduce((t, r) => t + Number(r.duration_sec || 0), 0);
  const inbound = rows.filter((r) => r.direction === 'inbound'); const outbound = rows.filter((r) => r.direction === 'outbound');
  const byOutcome = new Map();
  for (const r of rows) { const k = r.outcome || 'No outcome'; byOutcome.set(k, (byOutcome.get(k) || 0) + 1); }
  const callers = new Map();
  for (const r of rows) { const k = Number(r.contact_id); if (!callers.has(k)) callers.set(k, { contact: r.contact, phone: r.phone, calls: 0, seconds: 0 }); const c = callers.get(k); c.calls++; c.seconds += Number(r.duration_sec || 0); }
  const list = rows.map((r) => ({ id: Number(r.id), when: new Date(r.called_at).toISOString().slice(0, 16).replace('T', ' '), contact_id: Number(r.contact_id), contact: r.contact, phone: r.phone || '', direction: r.direction, outcome: r.outcome || '', minutes: Math.round((Number(r.duration_sec || 0) / 60) * 10) / 10, note: r.note, logged_by: r.logged_by || '' }));
  return {
    range: key,
    totals: { calls: rows.length, inbound: inbound.length, outbound: outbound.length, minutes: Math.round((sum(rows) / 60) * 10) / 10, avg_minutes: rows.length ? Math.round((sum(rows) / rows.length / 60) * 10) / 10 : null },
    byOutcome: [...byOutcome.entries()].map(([outcome, calls]) => ({ outcome, calls })).sort((a, b) => b.calls - a.calls || a.outcome.localeCompare(b.outcome)),
    topCallers: [...callers.values()].sort((a, b) => b.calls - a.calls || a.contact.localeCompare(b.contact)).slice(0, 10).map((c) => ({ ...c, minutes: Math.round((c.seconds / 60) * 10) / 10 })),
    list,
    recordings: 'No recordings: no phone system is connected, so only logged calls are counted.',
  };
}
export function paged(report, page) { return paginate(report.list, page, 25); }
// CSV of the chosen columns; every cell is formula-safe.
export async function callCsv(scope, opts = {}, columns = DEFAULT_COLUMNS) {
  const rep = await callReport(scope, opts);
  const cols = pickColumns(columns);
  const cell = (v) => `"${formulaSafe(String(v ?? '')).replaceAll('"', '""')}"`;
  const label = Object.fromEntries(COLUMNS);
  return { filename: 'calls.csv', count: rep.list.length, csv: [cols.map((c) => cell(label[c])).join(','), ...rep.list.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') };
}
