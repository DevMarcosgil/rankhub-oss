// src/crm/forecast-w13.js — W1.3 forecast (F-145 timeline, F-146 stage win percent and risk settings, GHL-73 summary cards).
// Reads stored rows only. An open deal counts for its expected close date (crm_opportunities.close_date); its win percent is its own
// (crm_opportunities.probability) or else its stage's (crm_stages.win_probability); a deal with neither counts for 0 in the weighted
// figures and is listed under "no win percent" so the gap is visible, never guessed. Risk comes from how late the close date is and
// how many times it was pushed later (close_pushes). Every query carries workspace and project and the caller's deal visibility.
import { q, one } from '../db.js';
import { tx, fail, activity, dealVisibilitySql } from './store.js';
import { requireLevel } from './pipeline-access.js';

export const PERIODS = ['week', 'month', 'quarter'];
export const DEFAULT_RISK = { medium_days: 1, high_days: 14, slip_medium: 1, slip_high: 3 };
export const PERIOD_COUNT = 6;

const ymd = (d) => d.toISOString().slice(0, 10);
const utc = (s) => new Date(`${s}T00:00:00Z`);
export function periodStart(dateStr, period) {
  const d = utc(dateStr);
  if (period === 'week') { const dow = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - dow); return ymd(d); }
  if (period === 'quarter') return ymd(new Date(Date.UTC(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / 3) * 3, 1)));
  return ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)));
}
export function addPeriod(startStr, period, n) {
  const d = utc(startStr);
  if (period === 'week') d.setUTCDate(d.getUTCDate() + 7 * n);
  else d.setUTCMonth(d.getUTCMonth() + (period === 'quarter' ? 3 : 1) * n);
  return ymd(d);
}
export function periodLabel(startStr, period) {
  const d = utc(startStr);
  if (period === 'week') return `Week of ${startStr}`;
  if (period === 'quarter') return `Q${Math.floor(d.getUTCMonth() / 3) + 1} ${d.getUTCFullYear()}`;
  return d.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

export async function riskSettings(scope) {
  const r = await one("SELECT v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=0 AND k='forecast_risk'", [scope.workspaceId, scope.projectId]);
  let raw = {}; try { raw = r ? JSON.parse(r.v) : {}; } catch { raw = {}; }
  const out = {};
  for (const k of Object.keys(DEFAULT_RISK)) { const n = Number(raw[k]); out[k] = Number.isInteger(n) && n >= 0 && n <= 3650 ? n : DEFAULT_RISK[k]; }
  return out;
}
export async function saveRiskSettings(scope, input) {
  const out = {};
  for (const k of Object.keys(DEFAULT_RISK)) {
    if (input[k] === undefined || input[k] === '') { out[k] = DEFAULT_RISK[k]; continue; }
    const n = Number(input[k]);
    if (!Number.isInteger(n) || n < 0 || n > 3650) fail(400, 'Risk thresholds are whole numbers of days or pushes (0-3650)');
    out[k] = n;
  }
  if (out.high_days < out.medium_days) fail(400, 'High risk must start at or after medium risk (days late)');
  if (out.slip_high < out.slip_medium) fail(400, 'High risk must start at or after medium risk (times pushed)');
  return tx(async db => {
    await db.run("INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,0,'forecast_risk',?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [scope.workspaceId, scope.projectId, JSON.stringify(out)]);
    await activity(db, scope, 'forecast.risk', null, `late ${out.medium_days}/${out.high_days} days, pushed ${out.slip_medium}/${out.slip_high} times`);
    return out;
  });
}
export function riskOf(deal, today, s) {
  if (!deal.close_date) return 'none';
  const late = Math.floor((utc(today) - utc(String(deal.close_date).slice(0, 10))) / 86400000);
  const pushes = Number(deal.close_pushes || 0);
  if ((late > 0 && late >= s.high_days) || (s.slip_high > 0 && pushes >= s.slip_high)) return 'high';
  if ((late > 0 && late >= s.medium_days) || (s.slip_medium > 0 && pushes >= s.slip_medium)) return 'medium';
  return 'low';
}

// input: pipeline_id (default: the first visible), period (week|month|quarter), owner (user id | 'none'), today (YYYY-MM-DD, tests)
export async function forecastTimeline(scope, input = {}) {
  const period = PERIODS.includes(input.period) ? input.period : 'month';
  const pipeId = Number(input.pipeline_id);
  if (!Number.isSafeInteger(pipeId) || pipeId < 1) fail(400, 'Choose a pipeline');
  await requireLevel(null, scope, pipeId, 'view');
  if (!await one('SELECT id FROM crm_pipelines WHERE id=? AND workspace_id=? AND project_id=?', [pipeId, scope.workspaceId, scope.projectId])) fail(404, 'Pipeline not found');
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(input.today || '')) ? String(input.today) : ymd(new Date());
  const settings = await riskSettings(scope);
  const vis = await dealVisibilitySql(scope, 'o');
  let ownerSql = ''; const ownerArgs = [];
  const owner = String(input.owner ?? '');
  if (owner === 'none') ownerSql = ' AND o.assignee_id IS NULL'; else if (/^\d{1,12}$/.test(owner)) { ownerSql = ' AND o.assignee_id=?'; ownerArgs.push(Number(owner)); }
  const rows = await q(`SELECT o.id, o.title, o.amount_cents, o.close_date, o.close_pushes, o.probability, o.status, o.assignee_id, o.last_activity_at, o.created_at, o.stage_changed_at, s.id AS stage_id, s.name AS stage_name, s.win_probability, ou.name AS owner_name
    FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id LEFT JOIN users ou ON ou.id=o.assignee_id AND ou.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND s.pipeline_id=? AND o.archived_at IS NULL${vis.sql}${ownerSql} ORDER BY o.close_date, o.id LIMIT 5000`, [scope.workspaceId, scope.projectId, pipeId, ...vis.args, ...ownerArgs]);
  const day = (v) => (v ? (v instanceof Date ? ymd(v) : String(v).slice(0, 10)) : null);
  const start = periodStart(today, period);
  const prevStart = addPeriod(start, period, -1);
  const endAll = addPeriod(start, period, PERIOD_COUNT);
  const pct = (d) => (d.probability != null ? Number(d.probability) : d.win_probability != null ? Number(d.win_probability) : null);
  const weigh = (d) => Math.round(Number(d.amount_cents || 0) * (pct(d) ?? 0) / 100);
  const open = rows.filter(d => d.status === 'open' || d.status == null);
  const bucket = (key, label, from, to) => ({ key, label, from, to, deals: 0, cents: 0, weighted_cents: 0, items: [] });
  const buckets = [bucket('overdue', 'Overdue', null, start), bucket('no_date', 'No close date', null, null)];
  for (let i = 0; i < PERIOD_COUNT; i++) { const f = addPeriod(start, period, i); buckets.push(bucket(`p${i}`, periodLabel(f, period), f, addPeriod(start, period, i + 1))); }
  buckets.push(bucket('later', 'Later', endAll, null));
  const hygiene = { no_amount: 0, no_close_date: 0, no_win_percent: 0, overdue: 0, idle_30: 0 };
  const noPercentStages = new Map();
  const risk = { low: 0, medium: 0, high: 0, none: 0 };
  for (const d of open) {
    const cd = day(d.close_date); const rk = riskOf({ ...d, close_date: cd }, today, settings);
    risk[rk] += 1;
    const b = !cd ? buckets[1] : cd < start ? buckets[0] : cd >= endAll ? buckets[buckets.length - 1] : buckets[2 + Math.min(PERIOD_COUNT - 1, Math.max(0, periodIndex(cd, start, period)))];
    b.deals += 1; b.cents += Number(d.amount_cents || 0); b.weighted_cents += weigh(d);
    if (b.items.length < 50) b.items.push({ id: Number(d.id), title: d.title, stage: d.stage_name, owner: d.owner_name || '', close_date: cd, amount_cents: Number(d.amount_cents || 0), win_percent: pct(d), weighted_cents: weigh(d), risk: rk });
    if (!Number(d.amount_cents)) hygiene.no_amount += 1;
    if (!cd) hygiene.no_close_date += 1;
    if (pct(d) == null) { hygiene.no_win_percent += 1; noPercentStages.set(d.stage_name, (noPercentStages.get(d.stage_name) || 0) + 1); }
    if (cd && cd < today) hygiene.overdue += 1;
    if (Date.now() - new Date(d.last_activity_at || d.created_at).getTime() > 30 * 86400000) hygiene.idle_30 += 1;
  }
  const sum = (list, f) => list.reduce((a, d) => a + f(d), 0);
  // Period comparison: the deals expected this period and last period, and what was won in each (by the day the deal reached its stage).
  const inRange = (cd, a, b) => cd && cd >= a && cd < b;
  const won = rows.filter(d => d.status === 'won');
  const wonIn = (a, b) => won.filter(d => { const w = day(d.stage_changed_at || d.created_at); return w >= a && w < b; });
  const cur = open.filter(d => inRange(day(d.close_date), start, addPeriod(start, period, 1)));
  const prev = open.filter(d => inRange(day(d.close_date), prevStart, start));
  const wc = wonIn(start, addPeriod(start, period, 1)); const wp = wonIn(prevStart, start);
  const block = (list, w) => ({ expected_deals: list.length, expected_cents: sum(list, d => Number(d.amount_cents || 0)), weighted_cents: sum(list, weigh), won_deals: w.length, won_cents: sum(w, d => Number(d.amount_cents || 0)) });
  return {
    pipeline_id: pipeId, period, today, period_start: start, risk_settings: settings,
    summary: {
      open_deals: open.length, open_cents: sum(open, d => Number(d.amount_cents || 0)), weighted_cents: sum(open, weigh),
      won_deals: won.length, won_cents: sum(won, d => Number(d.amount_cents || 0)), lost_deals: rows.filter(d => d.status === 'lost').length,
      current: { label: periodLabel(start, period), ...block(cur, wc) }, previous: { label: periodLabel(prevStart, period), ...block(prev, wp) },
    },
    buckets, risk, hygiene, stages_without_percent: [...noPercentStages.entries()].map(([name, deals]) => ({ name, deals })),
  };
}
function periodIndex(cd, start, period) {
  for (let i = 0; i < PERIOD_COUNT; i++) if (cd < addPeriod(start, period, i + 1)) return i;
  return PERIOD_COUNT - 1;
}
