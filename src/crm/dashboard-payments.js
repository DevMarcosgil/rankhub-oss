// Dashboard widget "Invoices and payments" (GHL parity W7.2, D-A1-088; flag CRM_DASHBOARD_PAYMENTS). Reads this project's own
// invoices and manual payments only: nothing is estimated, nothing calls a provider. Money follows money.view: for a login
// without it (hide = true) no amount appears in the kpis, tables, sort order or JSON, only counts.
// Assigned-only logins (W1.7) see only the invoices of contacts they may see (contactOwnSql, the same rule as the other widgets).
import { q } from '../db.js';
import { contactOwnSql } from '../field/job-access.js';

const n = (v) => Number(v || 0);
const NO_DATA = 'No data in this window.';
const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : null);

// Pure: payment rows grouped by method, with reversals (negative rows, reversal_of set) counted apart.
// rows: [{ method, payments, reversals, cents }] where cents is the net amount (reversals are negative).
export function paymentsByMethod(rows, hide) {
  const out = rows.map((r) => ({ method: String(r.method || 'other'), payments: n(r.payments), reversals: n(r.reversals), cents: n(r.cents) }));
  const total = out.reduce((t, r) => t + r.cents, 0);
  const sorted = hide ? out.sort((a, b) => a.method.localeCompare(b.method)) : out.sort((a, b) => (b.cents - a.cents) || a.method.localeCompare(b.method));
  return { rows: sorted, total, payments: out.reduce((t, r) => t + r.payments, 0), reversals: out.reduce((t, r) => t + r.reversals, 0) };
}

// win: { from: Date, to: Date|null } from dashboard-widgets resolveWindow. Returns { kpis, tables, note? }.
export async function buildPaymentsSection(scope, win, { hide = false } = {}) {
  const W = scope.workspaceId; const P = scope.projectId;
  const mine = await contactOwnSql(scope, 'oc');
  const mineDoc = mine.sql ? ` AND d.contact_id IN (SELECT oc.id FROM crm_contacts oc WHERE oc.workspace_id=${W} AND oc.project_id=${P}${mine.sql})` : '';
  const from = day(win.from); const to = win.to ? day(win.to) : null;
  const owed = await q(`SELECT COUNT(*) AS n, COALESCE(SUM(d.total_cents - d.paid_cents - d.credited_cents),0) AS cents FROM crm_documents d
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status IN ('issued','partial')${mineDoc}`, [W, P, ...mine.args]);
  const issued = await q(`SELECT COUNT(*) AS n, COALESCE(SUM(d.total_cents),0) AS cents FROM crm_documents d
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status IN ('issued','partial','paid') AND d.issue_date>=?${to ? ' AND d.issue_date<=?' : ''}${mineDoc}`, [W, P, from, ...(to ? [to] : []), ...mine.args]);
  const paid = await q(`SELECT p.method, SUM(p.reversal_of IS NULL) AS payments, SUM(p.reversal_of IS NOT NULL) AS reversals, COALESCE(SUM(p.amount_cents),0) AS cents
    FROM crm_manual_payments p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.received_on>=?${to ? ' AND p.received_on<=?' : ''}${mineDoc} GROUP BY p.method ORDER BY p.method LIMIT 50`, [W, P, from, ...(to ? [to] : []), ...mine.args]);
  const byMethod = paymentsByMethod(paid, hide);
  const kpis = [
    { label: 'Invoices awaiting payment', value: n(owed[0]?.n), ...(hide ? {} : { sub: `${money(owed[0]?.cents)} owed now` }) },
    { label: 'Invoices issued', value: n(issued[0]?.n), ...(hide ? {} : { sub: `${money(issued[0]?.cents)} billed in the window` }) },
    { label: 'Payments received', value: byMethod.payments, sub: hide ? `${byMethod.reversals} reversed` : `${money(byMethod.total)} net, ${byMethod.reversals} reversed` },
  ];
  const cols = [{ key: 'method', label: 'Method' }, { key: 'payments', label: 'Payments', kind: 'int' }, { key: 'reversals', label: 'Reversed', kind: 'int' }, ...(hide ? [] : [{ key: 'value', label: 'Net amount', align: 'right' }])];
  const rows = byMethod.rows.map((r) => (hide ? { method: r.method, payments: r.payments, reversals: r.reversals } : { method: r.method, payments: r.payments, reversals: r.reversals, value: money(r.cents) }));
  const any = rows.length || n(owed[0]?.n) || n(issued[0]?.n);
  return { kpis, tables: [{ title: 'Payments by method', columns: cols, rows, note: rows.length ? undefined : NO_DATA }], ...(any ? {} : { note: NO_DATA }) };
}
