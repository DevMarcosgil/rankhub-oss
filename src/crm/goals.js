// src/crm/goals.js - KW Wave 2 F6: CRM goal targets (actual vs target).
// What it is: the scoreboard KW Command shows on its home page and RankHub lacked —
// set a target for a period (deals won, won value, new contacts, activities done) and
// see the actual next to it with a pace marker: what should be done by today if the
// work were spread evenly across the period. Actuals are computed at read time from
// the tables that already hold the work (crm_opportunities, crm_contacts, crm_activity);
// there is no counters table to drift. Nothing here sends or changes any record.
// Table: crm_goals (migration 936). Money targets are integer cents, like everywhere.
import { q, one } from '../db.js';
import { fail, idOf } from './store.js';

export const METRICS = ['deals_won', 'won_value_cents', 'new_contacts', 'activities_done'];
export const METRIC_LABELS = { deals_won: 'Deals won', won_value_cents: 'Won value', new_contacts: 'New contacts', activities_done: 'Activities done' };
export const PERIOD_TYPES = ['month', 'quarter', 'year'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const dayMs = 86400000;
const isoDay = (d) => d.toISOString().slice(0, 10);

// The first and last day of the month / quarter / year containing `on` (a Date or YYYY-MM-DD).
export function periodWindow(periodType, on = new Date()) {
  const d = on instanceof Date ? on : new Date(`${on}T12:00:00Z`);
  const y = d.getUTCFullYear(); const m = d.getUTCMonth();
  if (periodType === 'year') return { starts_on: `${y}-01-01`, ends_on: `${y}-12-31` };
  if (periodType === 'quarter') {
    const qm = Math.floor(m / 3) * 3;
    const start = new Date(Date.UTC(y, qm, 1));
    const end = new Date(Date.UTC(y, qm + 3, 0));
    return { starts_on: isoDay(start), ends_on: isoDay(end) };
  }
  const start = new Date(Date.UTC(y, m, 1));
  const end = new Date(Date.UTC(y, m + 1, 0));
  return { starts_on: isoDay(start), ends_on: isoDay(end) };
}

export async function createGoal(scope, input = {}) {
  const metric = String(input.metric || '');
  if (!METRICS.includes(metric)) fail(400, `Choose a metric: ${METRICS.join(', ')}`);
  const target = Number(input.target);
  if (!Number.isFinite(target) || target <= 0 || Math.floor(target) !== target) fail(400, 'The target must be a whole number above zero');
  let periodType = String(input.period_type || 'month');
  if (!PERIOD_TYPES.includes(periodType)) fail(400, 'Choose a period: month, quarter or year');
  let starts = String(input.starts_on || ''); let ends = String(input.ends_on || '');
  if (starts || ends) {
    if (!DATE_RE.test(starts) || !DATE_RE.test(ends)) fail(400, 'Give the period as starts_on and ends_on (YYYY-MM-DD)');
    if (ends < starts) fail(400, 'The period ends before it starts');
    periodType = 'custom';
  } else {
    ({ starts_on: starts, ends_on: ends } = periodWindow(periodType, input.on ? new Date(`${input.on}T12:00:00Z`) : new Date()));
  }
  const r = await q('INSERT INTO crm_goals (workspace_id, project_id, period_type, metric, target, starts_on, ends_on, created_by) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, periodType, metric, target, starts, ends, scope.userId ?? null]);
  return { id: r.insertId, metric, target, period_type: periodType, starts_on: starts, ends_on: ends };
}

export async function deleteGoal(scope, goalId) {
  const id = idOf(goalId, 'Goal');
  const r = await q('DELETE FROM crm_goals WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Goal not found');
  return { id, deleted: true };
}

// One goal's actual for its own window. Won deals are dated by closed_at (falling back
// to created_at for a won row that never got a close stamp).
export async function goalActual(scope, goal) {
  const args = [scope.workspaceId, scope.projectId, goal.starts_on, goal.ends_on];
  let row;
  if (goal.metric === 'deals_won' || goal.metric === 'won_value_cents') {
    row = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS cents FROM crm_opportunities
      WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND status='won'
      AND COALESCE(closed_at, created_at) >= ? AND COALESCE(closed_at, created_at) < DATE_ADD(?, INTERVAL 1 DAY)`, args);
    return goal.metric === 'deals_won' ? Number(row.n) : Number(row.cents);
  }
  if (goal.metric === 'new_contacts') {
    row = await one(`SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)`, args);
    return Number(row.n);
  }
  row = await one(`SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND project_id=? AND created_at >= ? AND created_at < DATE_ADD(?, INTERVAL 1 DAY)`, args);
  return Number(row.n);
}

// Pace: the share of the period that has elapsed by `today`, applied to the target.
// Before the period starts nothing is expected; after it ends, all of it is.
export function paceFor(goal, actual, today = new Date()) {
  const start = new Date(`${goal.starts_on}T00:00:00Z`).getTime();
  const end = new Date(`${goal.ends_on}T00:00:00Z`).getTime() + dayMs;
  const now = new Date(`${isoDay(today)}T00:00:00Z`).getTime();
  const frac = Math.min(1, Math.max(0, (now - start) / (end - start)));
  const expected = Math.round(Number(goal.target) * frac);
  const delta = actual - expected;
  return { expected, pace_delta: delta, pace: delta > 0 ? 'ahead' : delta < 0 ? 'behind' : 'on pace' };
}

const out = (g, actual, today) => {
  const shaped = {
    id: Number(g.id), metric: g.metric, label: METRIC_LABELS[g.metric] || g.metric,
    target: Number(g.target), period_type: g.period_type, starts_on: isoDay(new Date(g.starts_on)), ends_on: isoDay(new Date(g.ends_on)),
    actual, pct: Number(g.target) > 0 ? Math.round((actual / Number(g.target)) * 100) : 0,
  };
  return { ...shaped, ...paceFor(shaped, actual, today) };
};

export async function listGoals(scope, { today = new Date() } = {}) {
  const rows = await q('SELECT * FROM crm_goals WHERE workspace_id=? AND project_id=? ORDER BY starts_on DESC, id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
  const shaped = [];
  for (const g of rows) shaped.push(out(g, await goalActual(scope, g), today));
  return shaped;
}
