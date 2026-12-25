// The transparency meter — "What your AI did" (harness spec Appendix C, the anti-meter rule).
//
// Every workspace can see what ran in its name and what the metered data calls cost — shown precisely
// because RankHub does not bill on it. This reads ONLY records that already exist; it invents nothing:
//   - usage_ledger: the metered external data calls made for the workspace (the same ledger /api/v1/usage
//     and Settings › Plan & usage already show), this month and the last 30 days by endpoint.
//   - spend_reservations per API key: what each connected AI key's paid calls used this month, settled at
//     their charge, pending/uncertain at their estimate (the same rule as /api/v1/usage's key block).
//   - va_work_log: the AI activity entries that exist today. HONEST LIMIT: at this base that table is
//     written only by the Pack D launch flows, so most workspaces' list is short or empty — Wave 2's
//     harness work log (written by central dispatch) is what fills it. The note below says so on the surface.
import { q, one } from '../db.js';
import { planFor, monthSpend, monthStartUtc } from '../plans.js';
import { entitlementsFor, displayLabel } from './entitlements.js';

export const ACTIVITY_NOTE = 'Data calls and key spend are complete — every metered call is ledgered. The activity list holds the AI work entries recorded so far; today only the launch flows write them, and the harness work log (Wave 2) records every AI action.';

export async function workspaceActivity(workspaceId, { days = 30, limit = 20 } = {}) {
  const wsId = Number(workspaceId);
  const ws = await one('SELECT id, plan FROM workspaces WHERE id = ?', [wsId]);
  const plan = planFor(ws);
  const ent = entitlementsFor(ws?.plan);
  const spent = await monthSpend(wsId);
  const since = new Date(Date.now() - Math.max(1, Math.min(90, Number(days) || 30)) * 86400000);
  const ledger = await q('SELECT endpoint, COUNT(*) AS calls, SUM(cached) AS cached, SUM(cost_usd) AS cost FROM usage_ledger WHERE workspace_id = ? AND ts >= ? GROUP BY endpoint ORDER BY cost DESC LIMIT 50', [wsId, since]);
  const keys = await q(`SELECT k.id, k.name, k.prefix, k.last_used_at, k.max_spend_usd_month,
      (SELECT COALESCE(SUM(CASE WHEN sr.state = 'settled' THEN sr.actual_usd ELSE sr.estimated_usd END), 0)
         FROM spend_reservations sr
        WHERE sr.api_key_id = k.id AND sr.workspace_id = k.workspace_id
          AND sr.state IN ('settled', 'reserved', 'uncertain') AND sr.created_at >= ?) AS used_usd
    FROM api_keys k WHERE k.workspace_id = ? AND k.revoked_at IS NULL ORDER BY k.id`, [monthStartUtc(), wsId]);
  const lim = Math.max(1, Math.min(50, Number(limit) || 20));
  const activity = await q(`SELECT id, actor_label, category, summary_text, created_at FROM va_work_log WHERE workspace_id = ? ORDER BY id DESC LIMIT ${lim}`, [wsId]);
  return {
    workspace_id: wsId,
    plan: ws?.plan || 'free',
    display_label: displayLabel(ws?.plan),
    price_usd: plan.priceUsd,
    caps: { projects: plan.projects, keywords: plan.keywords, pages: plan.pages, data_usd_per_month: plan.dataUsdPerMonth },
    harness: { features: ent.features, worklog_retention_days: ent.worklogRetentionDays },
    month_spend_usd: spent,
    keys: keys.map((k) => ({
      id: k.id, name: k.name, prefix: k.prefix, last_used_at: k.last_used_at,
      max_spend_usd_month: k.max_spend_usd_month == null ? null : Number(k.max_spend_usd_month),
      month_spend_usd: Number(k.used_usd || 0),
    })),
    last_30_days: ledger.map((r) => ({ endpoint: r.endpoint, calls: Number(r.calls), cached: Number(r.cached), cost_usd: Number(r.cost) })),
    recent_activity: activity.map((r) => ({ id: Number(r.id), actor_label: r.actor_label, category: r.category, summary_text: r.summary_text, created_at: r.created_at })),
    activity_note: ACTIVITY_NOTE,
  };
}
