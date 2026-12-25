// A workspace pays once. Each project still has to opt in. Never infer payment
// from a plan name, checkout return URL, trial click, or manual Field grant.
import { one } from '../db.js';
import { appsFor } from '../entitlements.js';
import { PLANS } from '../plans.js';

export const TRIAL_DAYS = 30;
const PAYMENT_ACTIONS = new Set(['purchase', 'renew', 'renewal', 'payment_succeeded', 'reactivate']);

// This workspace-level billing decision is limited to projects with a real
// trial record. Checkout does not re-enable a stopped or expired project.
export async function hasReceptionistTrial(workspace) {
  if (!['pro', 'agency'].includes(workspace.plan)) return false;
  return !!await one(`SELECT 1 FROM field_receptionist_settings r
    JOIN projects p ON p.id=r.project_id AND p.workspace_id=r.workspace_id
    JOIN workspace_apps wa ON wa.workspace_id=p.workspace_id AND wa.app='field'
    WHERE p.workspace_id=? AND wa.status='active' AND wa.provider IS NULL AND wa.subscription_id IS NULL
      AND (wa.ends_at IS NULL OR wa.ends_at>NOW(3))
      AND r.trial_started_at<=NOW(3) AND r.trial_ends_at>r.trial_started_at
      AND r.trial_ends_at<=DATE_ADD(r.trial_started_at, INTERVAL ? DAY) LIMIT 1`, [workspace.id,TRIAL_DAYS]);
}

export async function receptionistAccess({ workspaceId, projectId, userId }) {
  const row = await one(`SELECT w.plan, wa.status, wa.ends_at, wa.source, wa.provider, wa.subscription_id,
      s.status AS subscription_status, s.plan AS paid_plan, s.current_period_end,
      JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.plan')) AS sold_plan,
      JSON_UNQUOTE(JSON_EXTRACT(e.payload,'$.action')) AS payment_action,
      JSON_CONTAINS(s.apps, '"field"') AS includes_field,
      u.role='owner' AND u.email_verified_at IS NOT NULL AND u.deactivated_at IS NULL
        AND m.role='owner' AS direct_owner
    FROM projects p JOIN workspaces w ON w.id=p.workspace_id
    LEFT JOIN users u ON u.workspace_id=p.workspace_id AND u.id=?
    LEFT JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=u.id
    LEFT JOIN workspace_apps wa ON wa.workspace_id=p.workspace_id AND wa.app='field'
    LEFT JOIN billing_accounts a ON a.workspace_id=p.workspace_id AND a.provider=wa.provider
      AND a.active_subscription_id=BINARY wa.subscription_id
    LEFT JOIN billing_subscriptions s ON s.workspace_id=p.workspace_id AND s.provider=a.provider
      AND s.subscription_id=a.active_subscription_id AND s.customer_id=a.customer_id
    LEFT JOIN billing_events e ON e.workspace_id=p.workspace_id AND e.provider=s.provider
      AND e.event_id=s.last_event_id AND e.status='applied'
    WHERE p.workspace_id=? AND p.id=?`, [userId ?? null, workspaceId, projectId]);
  // Carrier callbacks have no browser app gate. The effective Field grant can
  // veto a paid plan or trial, but cannot supply the billing evidence below.
  const field = !!row && !!PLANS[row.plan]?.apps?.includes('field') && row.status === 'active'
    && (!row.ends_at || row.ends_at > new Date())
    && (await appsFor(workspaceId)).has('field');
  const internal = field && row.plan === 'internal';
  const paid = field && row.source === 'billing' && ['stripe','ghl'].includes(row.provider)
    && row.subscription_status === 'active' && row.paid_plan === row.plan && Number(row.includes_field) === 1
    && row.sold_plan === row.plan && PAYMENT_ACTIONS.has(row.payment_action)
    && row.current_period_end > new Date();
  return { owner: !!row?.direct_owner, field, included: internal || paid,
    trialEligible: field && !internal && !row.provider && !row.subscription_id };
}

export function verifiedPlan(settings, plan, access, now = new Date()) {
  const start = settings?.trial_started_at, end = settings?.trial_ends_at;
  let status = plan.status;
  if (plan.stored === 'active' && !access.included) status = 'payment_required';
  if (plan.stored === 'trial' && !(access.trialEligible && start && start <= now && end > now
      && end - start <= TRIAL_DAYS * 86400000)) status = 'trial_expired';
  return { ...plan, status, trial_ends_at: status === 'trial' ? end : null, included: access.included,
    canStart: access.trialEligible && !start && !end && ['not_started','off'].includes(plan.stored) };
}

// Called inside the billing transaction, after the subscription and its grants
// have been written. A concurrent switch-off wins regardless of lock order.
export async function convertRunningTrials(conn, workspaceId, event) {
  if (!PAYMENT_ACTIONS.has(event.action) || event.status !== 'active' || !['pro','agency'].includes(event.plan)
      || !event.apps.includes('field') || !(new Date(event.currentPeriodEnd) > new Date())) return;
  const [rows] = await conn.query(`SELECT r.project_id FROM field_receptionist_settings r
    JOIN projects p ON p.id=r.project_id AND p.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.plan_status='trial'`, [workspaceId]);
  for (const {project_id} of rows) {
    await conn.query(`UPDATE field_receptionist_settings SET plan_status='active'
      WHERE workspace_id=? AND project_id=? AND plan_status='trial'
        AND trial_started_at<=NOW(3) AND trial_ends_at>NOW(3)
        AND trial_ends_at<=DATE_ADD(trial_started_at,INTERVAL ? DAY)`, [workspaceId,project_id,TRIAL_DAYS]);
  }
}
