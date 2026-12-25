// The global and per-workspace locks in budgets.js protect this read + the
// reservation INSERT. Usage history predates migration 743. Count those rows
// too, and cover the interval between a provider settlement and recordUsage.
import { getPool } from '../db.js';
import { monthStartUtc, planFor } from '../plans.js';
import { TRUE_PLAN_BUNDLE } from '../launch/phase0-core.js';

export async function employeeBudget(workspaceId, conn = getPool(), now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const month = monthStartUtc(now);
  // One read snapshot. Each linked usage row already contributes its metered
  // cost, so add only the excess, if any, from the provider ledger.
  const [[r]] = await conn.query(`SELECT w.plan, s.enabled, s.plan AS ai_plan, s.monthly_cap_cents,
    u.metered, u.today, h.pending_calls, h.pending_usd, h.extra, h.extra_today
    FROM workspaces w
    LEFT JOIN crm_ai_settings s ON s.workspace_id=w.id
    CROSS JOIN (
      SELECT COALESCE(SUM(cost_micro),0) AS metered,
        COALESCE(SUM(IF(created_at>=?,cost_micro,0)),0) AS today
      FROM crm_ai_usage WHERE workspace_id=? AND status='ok' AND created_at>=?
    ) u
    CROSS JOIN (
      SELECT COALESCE(SUM(is_pending),0) AS pending_calls,
        COALESCE(SUM(IF(is_pending,estimated_usd,0)),0) AS pending_usd,
        COALESCE(SUM(extra_micro),0) AS extra, COALESCE(SUM(IF(created_at>=?,extra_micro,0)),0) AS extra_today
      FROM (
        SELECT r.created_at, r.estimated_usd, (r.state IN ('reserved','uncertain')) AS is_pending,
          GREATEST(0, ROUND(IF(r.state='settled',r.actual_usd,r.estimated_usd)*1000000) - COALESCE(c.cost_micro,0)) AS extra_micro
        FROM spend_reservations r
        LEFT JOIN crm_ai_usage c ON c.workspace_id=r.workspace_id AND c.id=r.crm_ai_usage_id AND c.status='ok'
        WHERE r.workspace_id=? AND r.created_at>=? AND r.state IN ('reserved','uncertain','settled')
          AND r.crm_ai_usage_id IS NOT NULL
      ) billed
    ) h WHERE w.id=?`, [day, workspaceId, month, day, workspaceId, month, workspaceId]);
  if (!r) throw Object.assign(new Error('Workspace not found.'), { code: 'workspace_required' });
  const plan = planFor(r);
  const dataCapCents = Math.round(plan.dataUsdPerMonth * 100);
  const limits = (TRUE_PLAN_BUNDLE[r.plan] || TRUE_PLAN_BUNDLE.free).limits;
  const internal = r.plan === 'internal';
  const aiCapCents = Math.min(dataCapCents, internal ? dataCapCents : limits.ai_workspace_monthly_cap_cents,
    r.ai_plan === 'capped' ? Number(r.monthly_cap_cents) : dataCapCents);
  return {
    month: month.toISOString().slice(0, 7), enabled: !!Number(r.enabled), plan: plan.label,
    dataCapCents, aiCapCents, dailyCapCents: internal ? aiCapCents : Math.min(aiCapCents, limits.ai_daily_cap_cents),
    requestCapCents: internal ? aiCapCents : Math.min(aiCapCents, limits.ai_request_cap_cents),
    pendingCalls: Number(r.pending_calls), pendingMicro: Math.round(Number(r.pending_usd) * 1000000),
    usedMicro: Number(r.metered) + Number(r.extra), todayMicro: Number(r.today) + Number(r.extra_today),
  };
}

export async function checkEmployeeBudget(conn, workspaceId, estimateMicro, now) {
  const usage = await employeeBudget(workspaceId, conn, now);
  const refuse = message => { throw Object.assign(new Error(message), { code: 'cap_reached' }); };
  if (!usage.enabled) refuse('AI Employee is off for this workspace.');
  if (usage.usedMicro + estimateMicro > usage.aiCapCents * 10000) refuse('Monthly AI cap reached, including pending calls.');
  if (usage.todayMicro + estimateMicro > usage.dailyCapCents * 10000) refuse('Daily AI cap reached, including pending calls.');
  if (estimateMicro > usage.requestCapCents * 10000) refuse('That request exceeds the AI per-call cap.');
}
