// src/field/budget-commissions.js
// Budgets vs actuals and commissions (migration 108). A budget is the planned cents for one cost type on one
// job; actuals are what Job Costing, A/P and the time entries already hold, so a budget never changes a total
// anywhere else. A commission plan says how a rep's cut is figured (basis x rate in basis points, plus a flat
// amount); computing one writes a field_commissions row with its status. Nothing here moves money: a paid
// status is bookkeeping Marcos ticks after paying outside the app. Money is cents.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { requireJobAccess, jobFilterSql } from './job-access.js'; // BUG-002
import * as store from './store.js';
import * as team from './team.js'; // r11 BUG-014

// r11 BUG-014 (2026-10-05): a role without money.edit or admin sees only the commissions whose worker is linked to its
// own login (field_workers.user_id). A commission typed against a free-text rep (no worker) is hidden from such a role.
// money.view itself is NOT split into "job prices" vs "company money" this round (a decision for Marcos).
// No userId (system jobs, the worker) = every row.
export async function seesAllCommissions(scope) {
  if (!scope || !scope.userId) return true;
  return (await team.can(scope, 'money.edit')) || (await team.can(scope, 'admin'));
}
// ' AND <col>=?' when the login is limited to its own commissions; col is the worker's user_id column.
export async function ownCommissionSql(scope, col = 'w.user_id') {
  if (await seesAllCommissions(scope)) return { sql: '', args: [], own_only: false };
  return { sql: ` AND ${col}=?`, args: [Number(scope.userId)], own_only: true };
}

export const COST_TYPES = ['materials', 'sub_labor', 'employee_labor', 'other'];
export const COST_LABELS = { materials: 'Materials', sub_labor: 'Sub labor', employee_labor: 'Employee labor', other: 'Other (A/P not on a costing line)' };
export const BASES = ['gross_profit', 'revenue', 'collected'];
export const BASIS_LABELS = { gross_profit: 'Gross profit (price - total cost)', revenue: 'Revenue (price)', collected: 'Collected (payments received)' };
export const COMMISSION_STATUSES = ['pending', 'approved', 'paid'];
// BUG-049 (kept rule, shown in the UI): a paid commission is bookkeeping of money already paid outside the app.
export const PAID_RULE = 'A paid commission stays on the books. Revert it to approved first, then remove it.';
const pick = (v, list, label) => { const s = String(v ?? ''); if (!list.includes(s)) fail(400, `${label} must be one of: ${list.join(', ')}`); return s; };

async function lockJob(db, scope, jobId) {
  const row = await db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  await requireJobAccess(scope, row.id, 'Job not found', db); // BUG-002: assigned-only roles; read inside this transaction (6-connection pool)
  if (row.archived_at) fail(409, 'This job is archived.');
  return row;
}

// ---- budgets ----
export async function setBudget(scope, input) {
  const costType = pick(input.cost_type, COST_TYPES, 'Cost type');
  const planned = store.centsOf(input.planned, 'Planned');
  if (planned == null) fail(400, 'Planned amount is required');
  const note = str(input.note, { max: 255, label: 'Note' });
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const before = await db.get('SELECT * FROM field_budgets WHERE job_id=? AND cost_type=?', [job.id, costType]);
    await db.run('INSERT INTO field_budgets (workspace_id, project_id, job_id, cost_type, planned_cents, note) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE planned_cents=VALUES(planned_cents), note=VALUES(note)', [scope.workspaceId, scope.projectId, job.id, costType, planned, note]);
    await store.writeLog(db, scope, job.id, 'budget', `Budget ${COST_LABELS[costType]}: ${before ? store.money(before.planned_cents) : '(none)'} → ${store.money(planned)}${note ? ` (${note})` : ''}`);
    return { job_id: job.id, cost_type: costType, planned_cents: planned };
  });
}
export async function removeBudget(scope, input) {
  const costType = pick(input.cost_type, COST_TYPES, 'Cost type');
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const r = await db.run('DELETE FROM field_budgets WHERE job_id=? AND cost_type=?', [job.id, costType]);
    if (!r.affectedRows) fail(404, 'No budget for that cost type');
    await store.writeLog(db, scope, job.id, 'budget', `Budget ${COST_LABELS[costType]} removed`);
    return { job_id: job.id, cost_type: costType };
  });
}
// Actual spend per cost type for a job: materials / sub labor / employee labor from Job Costing, other = A/P bills;
// tracked labor (time entries x rate) is shown beside employee labor, never added, same as Job Profit.
export async function actualsForJob(scope, jobId) {
  const [k, p, t] = await Promise.all([
    one('SELECT COALESCE(SUM(materials_cents),0) AS materials, COALESCE(SUM(sub_labor_cents),0) AS sub_labor, COALESCE(SUM(employee_labor_cents),0) AS employee_labor FROM field_costs WHERE job_id=? AND workspace_id=?', [jobId, scope.workspaceId]),
    one('SELECT COALESCE(SUM(amount_cents),0) AS other FROM field_ap WHERE job_id=? AND workspace_id=?', [jobId, scope.workspaceId]),
    one('SELECT COALESCE(SUM(e.minutes),0) AS minutes, COALESCE(SUM(ROUND(e.minutes * w.hourly_rate_cents / 60)),0) AS cost FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id WHERE e.job_id=? AND e.workspace_id=? AND e.minutes IS NOT NULL', [jobId, scope.workspaceId]),
  ]);
  return { materials: Number(k.materials), sub_labor: Number(k.sub_labor), employee_labor: Number(k.employee_labor), other: Number(p.other), tracked_labor_minutes: Number(t.minutes), tracked_labor_cents: Number(t.cost) };
}
export async function budgetForJob(scope, jobId) {
  await requireJobAccess(scope, jobId); // r11: assigned-only roles
  const rows = await q('SELECT * FROM field_budgets WHERE job_id=? AND workspace_id=? ORDER BY FIELD(cost_type, ?, ?, ?, ?)', [jobId, scope.workspaceId, ...COST_TYPES]);
  const actuals = await actualsForJob(scope, jobId);
  const byType = Object.fromEntries(rows.map(r => [r.cost_type, r]));
  const lines = COST_TYPES.map(ct => {
    const b = byType[ct]; const planned = b ? Number(b.planned_cents) : null; const actual = actuals[ct];
    return { cost_type: ct, label: COST_LABELS[ct], planned_cents: planned, actual_cents: actual, variance_cents: planned == null ? null : planned - actual, note: b?.note || '', pct_used: planned ? Math.round((actual / planned) * 1000) / 10 : null };
  });
  const budgeted = lines.filter(l => l.planned_cents != null);
  const planned = budgeted.reduce((a, l) => a + l.planned_cents, 0);
  const actual = COST_TYPES.reduce((a, ct) => a + actuals[ct], 0);
  return { lines, has_budget: budgeted.length > 0, totals: { planned_cents: budgeted.length ? planned : null, actual_cents: actual, budgeted_actual_cents: budgeted.reduce((a, l) => a + l.actual_cents, 0), variance_cents: budgeted.length ? planned - budgeted.reduce((a, l) => a + l.actual_cents, 0) : null }, tracked_labor_minutes: actuals.tracked_labor_minutes, tracked_labor_cents: actuals.tracked_labor_cents };
}
// Planned total per job for the Job Profit report: only jobs with at least one budget line appear.
export async function budgetsByJob(scope) {
  const rows = await q('SELECT job_id, SUM(planned_cents) AS planned_cents, COUNT(*) AS line_count, GROUP_CONCAT(cost_type) AS types FROM field_budgets WHERE workspace_id=? AND project_id=? GROUP BY job_id', [scope.workspaceId, scope.projectId]);
  return new Map(rows.map(r => [Number(r.job_id), { planned_cents: Number(r.planned_cents), lines: Number(r.line_count), types: String(r.types || '').split(',') }]));
}

// ---- commission plans ----
function planFields(input, base = {}) {
  const out = {
    name: input.name === undefined ? base.name : str(input.name, { max: 80, min: 1, label: 'Plan name' }),
    basis: input.basis === undefined ? base.basis : pick(input.basis, BASES, 'Basis'),
    applies_to_role: input.applies_to_role === undefined ? (base.applies_to_role ?? '') : str(input.applies_to_role, { max: 40, label: 'Role' }),
  };
  if (input.rate_pct !== undefined) { const n = Number(String(input.rate_pct).replace('%', '')); if (!Number.isFinite(n) || n < 0 || n > 100) fail(400, 'Rate must be a percent from 0 to 100'); out.rate_bp = Math.round(n * 100); }
  else if (input.rate_bp !== undefined) { const n = Number(input.rate_bp); if (!Number.isInteger(n) || n < 0 || n > 10000) fail(400, 'Rate must be 0 to 10000 basis points'); out.rate_bp = n; }
  else out.rate_bp = Number(base.rate_bp ?? 0);
  out.flat_cents = input.flat === undefined ? Number(base.flat_cents ?? 0) : (store.centsOf(input.flat, 'Flat amount') ?? 0);
  if (!out.name) fail(400, 'Plan name is required');
  if (!out.basis) fail(400, 'Basis is required');
  return out;
}
export async function listPlans(scope, { all = false } = {}) {
  return q(`SELECT p.*, (SELECT COUNT(*) FROM field_commissions m WHERE m.plan_id=p.id) AS used FROM field_commission_plans p WHERE p.workspace_id=? AND p.project_id=?${all ? '' : ' AND p.active=1'} ORDER BY p.active DESC, p.name`, [scope.workspaceId, scope.projectId]);
}
export async function createPlan(scope, input) {
  const f = planFields(input);
  return tx(async db => {
    const r = await db.run('INSERT INTO field_commission_plans (workspace_id, project_id, name, basis, rate_bp, flat_cents, applies_to_role) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, f.name, f.basis, f.rate_bp, f.flat_cents, f.applies_to_role]);
    await activity(db, scope, 'field.commission_plan.created', r.insertId, f.name);
    return { id: r.insertId, ...f };
  });
}
export async function updatePlan(scope, input) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_commission_plans WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.plan_id, 'Plan'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Plan not found');
    const f = planFields(input, row);
    const active = input.active === undefined ? Number(row.active) : (input.active === '1' || input.active === 1 || input.active === true ? 1 : 0);
    await db.run('UPDATE field_commission_plans SET name=?, basis=?, rate_bp=?, flat_cents=?, applies_to_role=?, active=? WHERE id=?', [f.name, f.basis, f.rate_bp, f.flat_cents, f.applies_to_role, active, row.id]);
    await activity(db, scope, 'field.commission_plan.updated', row.id, f.name);
    return { id: row.id, ...f, active };
  });
}

// ---- commissions on a job ----
// The basis amount comes from the same numbers as Job Profit: price (picked bid, else Repair Price), total cost
// (Job Costing + A/P), received (A/R and invoice payments). A job without a price has no basis for gross profit or revenue.
export async function basisForJob(scope, jobId, basis) {
  const r = await one(`SELECT j.price_cents,
      (SELECT MAX(CASE WHEN picked=1 THEN amount_cents END) FROM field_bids b WHERE b.job_id=j.id) AS picked_cents,
      (SELECT COALESCE(SUM(COALESCE(materials_cents,0)+COALESCE(sub_labor_cents,0)+COALESCE(employee_labor_cents,0)),0) FROM field_costs k WHERE k.job_id=j.id) AS costs_cents,
      (SELECT COALESCE(SUM(amount_cents),0) FROM field_ap p WHERE p.job_id=j.id) AS ap_cents,
      (SELECT COALESCE(SUM(paid_cents),0) FROM field_ar a WHERE a.job_id=j.id) + (SELECT COALESCE(SUM(d.paid_cents),0) FROM crm_documents d WHERE d.field_job_id=j.id AND d.workspace_id=j.workspace_id AND d.kind='invoice' AND d.status NOT IN ('draft','void')) AS received_cents
    FROM field_jobs j WHERE j.id=? AND j.workspace_id=?`, [jobId, scope.workspaceId]);
  const price = r.picked_cents != null ? Number(r.picked_cents) : r.price_cents != null ? Number(r.price_cents) : null;
  if (basis === 'collected') return Number(r.received_cents);
  if (price == null) fail(400, 'This job has no price yet, so there is no revenue or gross profit to base a commission on');
  return basis === 'revenue' ? price : price - Number(r.costs_cents) - Number(r.ap_cents);
}
export function computeCommission(plan, basisCents) {
  // Basis points round half away from zero on the cents; a negative gross profit yields a negative (owed-back) amount.
  const pct = Math.round((Number(basisCents) * Number(plan.rate_bp)) / 10000);
  return pct + Number(plan.flat_cents || 0);
}
export async function computeForJob(scope, input) {
  return tx(async db => {
    const job = await lockJob(db, scope, input.job_id);
    const plan = await db.get('SELECT * FROM field_commission_plans WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.plan_id, 'Plan'), scope.workspaceId, scope.projectId]);
    if (!plan) fail(404, 'Plan not found');
    if (!Number(plan.active)) fail(409, 'That plan is retired');
    let workerId = null; let rep = '';
    if (input.worker_id) {
      const w = await db.get('SELECT * FROM field_workers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.worker_id, 'Worker'), scope.workspaceId, scope.projectId]);
      if (!w) fail(404, 'Worker not found');
      workerId = w.id; rep = w.name;
    } else rep = str(input.sales_rep ?? job.sales_rep, { max: 80, label: 'Rep' });
    if (!rep) fail(400, 'Pick a worker or type the sales rep');
    const basisCents = await basisForJob(scope, job.id, plan.basis);
    const computed = computeCommission(plan, basisCents);
    const note = str(input.note, { max: 255, label: 'Note' });
    const r = await db.run('INSERT INTO field_commissions (workspace_id, project_id, job_id, worker_id, sales_rep, plan_id, basis_cents, computed_cents, note) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, workerId, workerId ? '' : rep, plan.id, basisCents, computed, note]);
    await store.writeLog(db, scope, job.id, 'commission', `Commission for ${rep} on plan "${plan.name}": ${store.money(computed)} (${BASIS_LABELS[plan.basis].split(' (')[0]} ${store.money(basisCents)} x ${(plan.rate_bp / 100).toFixed(2)}%${Number(plan.flat_cents) ? ` + ${store.money(plan.flat_cents)}` : ''}), pending`, { commission_id: r.insertId, subject_worker_id: workerId }); // r12 log privacy (128)
    return { id: r.insertId, job_id: job.id, rep, basis_cents: basisCents, computed_cents: computed, status: 'pending' };
  });
}
export async function setCommissionStatus(scope, input) {
  const status = pick(input.status, COMMISSION_STATUSES, 'Status');
  return tx(async db => {
    const row = await db.get('SELECT m.*, pl.name AS plan_name, w.name AS worker_name FROM field_commissions m JOIN field_commission_plans pl ON pl.id=m.plan_id LEFT JOIN field_workers w ON w.id=m.worker_id WHERE m.id=? AND m.workspace_id=? AND m.project_id=? FOR UPDATE', [idOf(input.commission_id, 'Commission'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Commission not found');
    await requireJobAccess(scope, row.job_id, 'Commission not found'); // r11: assigned-only roles
    if (row.status === status) return { id: row.id, status };
    // paid_at is stamped on the way to paid and cleared when a paid row is reopened (bookkeeping only).
    await db.run('UPDATE field_commissions SET status=?, paid_at=? WHERE id=?', [status, status === 'paid' ? new Date() : null, row.id]);
    await store.writeLog(db, scope, row.job_id, 'commission', `Commission for ${row.worker_name || row.sales_rep} (${store.money(row.computed_cents)}): ${row.status} → ${status}`, { commission_id: row.id, subject_worker_id: row.worker_id }); // r12 log privacy (128)
    return { id: row.id, status };
  });
}
export async function removeCommission(scope, input) {
  return tx(async db => {
    const row = await db.get('SELECT m.*, w.name AS worker_name FROM field_commissions m LEFT JOIN field_workers w ON w.id=m.worker_id WHERE m.id=? AND m.workspace_id=? AND m.project_id=? FOR UPDATE', [idOf(input.commission_id, 'Commission'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Commission not found');
    await requireJobAccess(scope, row.job_id, 'Commission not found'); // r11: assigned-only roles
    if (row.status === 'paid') fail(409, PAID_RULE);
    await db.run('DELETE FROM field_commissions WHERE id=?', [row.id]);
    await store.writeLog(db, scope, row.job_id, 'commission', `Commission for ${row.worker_name || row.sales_rep} (${store.money(row.computed_cents)}) removed`, { commission_id: row.id, subject_worker_id: row.worker_id }); // r12 log privacy (128)
    return { id: row.id };
  });
}
const COMMISSION_SELECT = 'm.*, pl.name AS plan_name, pl.basis, pl.rate_bp, pl.flat_cents, COALESCE(w.name, m.sales_rep) AS rep, j.job_code';
const COMMISSION_FROM = 'FROM field_commissions m JOIN field_commission_plans pl ON pl.id=m.plan_id JOIN field_jobs j ON j.id=m.job_id LEFT JOIN field_workers w ON w.id=m.worker_id';
export async function commissionsForJob(scope, jobId) {
  await requireJobAccess(scope, jobId); // r11: assigned-only roles
  const own = await ownCommissionSql(scope); // r11 BUG-014
  return q(`SELECT ${COMMISSION_SELECT} ${COMMISSION_FROM} WHERE m.job_id=? AND m.workspace_id=?${own.sql} ORDER BY m.id DESC`, [jobId, scope.workspaceId, ...own.args]);
}
export async function listCommissions(scope, input = {}) {
  let where = 'm.workspace_id=? AND m.project_id=?'; const args = [scope.workspaceId, scope.projectId];
  if (input.status) { where += ' AND m.status=?'; args.push(pick(input.status, COMMISSION_STATUSES, 'Status')); }
  const only = await jobFilterSql(scope, 'm.job_id'); where += only.sql; args.push(...only.args); // r11: assigned-only roles
  const own = await ownCommissionSql(scope); where += own.sql; args.push(...own.args); // r11 BUG-014: own commissions only
  const rows = await q(`SELECT ${COMMISSION_SELECT} ${COMMISSION_FROM} WHERE ${where} ORDER BY m.id DESC LIMIT 1000`, args);
  const sum = st => rows.filter(r => !st || r.status === st).reduce((a, r) => a + Number(r.computed_cents), 0);
  return { rows, own_only: own.own_only, totals: { count: rows.length, total_cents: sum(), pending_cents: sum('pending'), approved_cents: sum('approved'), paid_cents: sum('paid') } };
}
