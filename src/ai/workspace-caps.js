// Source of truth for admissions and the owner read-back. Prices and limits
// cross this boundary once. All comparisons use integer millionths of a dollar.
import { getPool } from '../db.js';
import { PLANS, monthStartUtc } from '../plans.js';
import { TRUE_PLAN_BUNDLE } from '../launch/phase0-core.js';

const providers = ['anthropic','claude','openai','gemini','mistral'];
const seoAi = '^(ai_optimization/|serp/google/ai_mode/)';
const seoPattern = new RegExp(seoAi);
export const isMeteredModel = (provider, endpoint) => providers.includes(provider)
  || (provider === 'dataforseo' && seoPattern.test(endpoint));
const cent = 10000;
function units(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid AI budget value');
  return n;
}

export function aiLimits(plan, settings) {
  const tier = TRUE_PLAN_BUNDLE[plan]?.limits;
  const shared = units(Math.floor(PLANS[plan].dataUsdPerMonth * 100)) * cent;
  const selected = settings?.mode === 'capped' ? units(settings.selected ?? 0) * cent : shared;
  // Internal workspaces have their own configured allowance, never a customer tier.
  const month = Math.min(shared, selected, tier ? tier.ai_workspace_monthly_cap_cents * cent : shared);
  const day = Math.min(month, tier ? tier.ai_daily_cap_cents * cent : month);
  return { month, day, request: Math.min(day, tier ? tier.ai_request_cap_cents * cent : day), shared };
}

async function modelUsage(workspaceId, conn, now) {
  const month = monthStartUtc(now);
  const day = new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate()));
  // No project filter here. One workspace pays for all its projects together.
  // Only its owner can see this aggregation. No prompts or project records leave it.
  const [[settings]] = await conn.query(`SELECT w.plan, a.plan AS mode, a.monthly_cap_cents AS selected
    FROM workspaces w LEFT JOIN crm_ai_settings a ON a.workspace_id=w.id WHERE w.id=?`,[workspaceId]);
  if (!settings || !Object.hasOwn(PLANS,settings.plan)) throw new Error('Unknown workspace plan');
  const limits = aiLimits(settings.plan,settings);
  const [rows] = await conn.query(`SELECT provider, state, COUNT(*) AS calls,
    SUM(IF(state='settled',actual_usd,estimated_usd)*1000000) AS amount,
    SUM(IF(created_at>=?,IF(state='settled',actual_usd,estimated_usd)*1000000,0)) AS today
    FROM spend_reservations WHERE workspace_id=? AND created_at>=?
      AND state IN ('reserved','uncertain','settled') AND
      (provider IN (?) OR (provider='dataforseo' AND endpoint REGEXP ?))
    GROUP BY provider,state ORDER BY provider,state`,[day,workspaceId,month,providers,seoAi]);
  const summary = { limits, settled:0, pending:0, uncertain:0, today:0, heldToday:0, calls:0, providers:[],
    date:day.toISOString().slice(0,10), tier:PLANS[settings.plan].label };
  const totals = new Map();
  for (const row of rows) {
    const amount = units(row.amount);
    const kind = row.state === 'reserved' ? 'pending' : row.state;
    summary[kind] += amount;
    summary.today += units(row.today);
    if (kind !== 'settled') summary.heldToday += units(row.today);
    summary.calls += units(row.calls);
    const entry = totals.get(row.provider) || { name:row.provider, settled:0, held:0 };
    entry[kind === 'settled' ? 'settled' : 'held'] += amount;
    totals.set(row.provider, entry);
  }
  summary.providers = [...totals.values()];
  // Legacy Employee records overlap settled provider charges. Use the higher
  // historical total as a floor, never add the same cost twice.
  const [[legacy]] = await conn.query(`SELECT COALESCE(SUM(cost_micro),0) AS amount,
    COALESCE(SUM(IF(created_at>=?,cost_micro,0)),0) AS today FROM crm_ai_usage
    WHERE workspace_id=? AND created_at>=? AND status='ok'`,[day,workspaceId,month]);
  summary.legacyDifference = Math.max(0,units(legacy.amount)-summary.settled);
  summary.monthLeft = Math.max(0,limits.month - summary.settled - summary.legacyDifference - summary.pending - summary.uncertain);
  const today = Math.max(summary.today, units(legacy.today) + summary.heldToday);
  summary.dayLeft = Math.max(0,Math.min(limits.day - today,summary.monthLeft));
  return summary;
}

// DataForSEO and other non-model calls also use the general allowance. For
// admissions budgets.js already enforces this under the very same locks.
export async function workspaceAiUsage(workspaceId, now = new Date()) {
  const conn = getPool();
  const usage = await modelUsage(workspaceId,conn,now);
  const month = monthStartUtc(now);
  const [[settled]] = await conn.query(`SELECT COALESCE(SUM(cost_usd),0) * 1000000 AS used
    FROM usage_ledger WHERE workspace_id=? AND ts>=?`, [workspaceId,month]);
  const [[held]] = await conn.query(`SELECT COALESCE(SUM(estimated_usd),0) * 1000000 AS used
    FROM spend_reservations WHERE workspace_id=? AND created_at>=? AND state IN ('reserved','uncertain')`,
    [workspaceId,month]);
  usage.sharedLeft = Math.max(0,usage.limits.shared - units(settled.used) - units(held.used));
  usage.monthLeft = Math.min(usage.monthLeft,usage.sharedLeft);
  usage.dayLeft = Math.min(usage.dayLeft,usage.monthLeft);
  return usage;
}

export async function checkAiReservation(conn, workspaceId, estimate, now) {
  if (!Number.isSafeInteger(estimate) || estimate <= 0) {
    throw Object.assign(new Error('AI calls need a positive cost estimate.'),{code:'bad_cost'});
  }
  const usage = await modelUsage(workspaceId,conn,now);
  const limit = estimate > usage.limits.request ? 'single request'
    : estimate > usage.monthLeft ? 'monthly' : estimate > usage.dayLeft ? 'daily' : null;
  if (limit) throw Object.assign(new Error(`The workspace AI ${limit} limit would be exceeded.`),
    {code:'ai_cap_reached',statusCode:402});
}

// Preserve sub-cent usage instead of displaying small charges as $0.00.
export function formatMicro(value) {
  const n = units(value);
  const decimal = String(n % 1000000).padStart(6,'0').replace(/0+$/,'').padEnd(2,'0');
  return '$' + Math.floor(n / 1000000) + '.' + decimal;
}
