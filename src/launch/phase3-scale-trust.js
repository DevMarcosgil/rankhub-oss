// Pack D — Phase 3: Metering -> Rebilling Automation (Ship Dark),
// Agency Self-Serve White-Label Provisioning, Trust Package (Real Health Data + DPA/Backup slots).

import { getTruePlan, PACK_D_FLAGS } from './phase0-core.js';

// Phase 3 #21: Metering -> Rebilling draft engine (integer cents, owner-approval gated, zero live charges).
export function buildRebillDraftInvoice({
  workspaceId,
  projectId = 0,
  periodKey = '2026-12',
  usageCents = 0,
  markupPct = 0,
} = {}) {
  const usage = Math.max(0, Math.round(Number(usageCents) || 0));
  const pct = Math.max(0, Math.min(100, Number(markupPct) || 0));
  const markup = Math.round((usage * pct) / 100);
  return {
    workspace_id: Number(workspaceId),
    project_id: Number(projectId || 0),
    period_key: String(periodKey),
    usage_cents: usage,
    markup_cents: markup,
    total_cents: usage + markup,
    status: 'draft_pending_approval',
    owner_approved: false,
    charge_executed: false,
    live_charge_enabled: PACK_D_FLAGS.REBILL_AUTO_CHARGE_ENABLED,
  };
}

// Phase 3 #22: Agency Self-Serve on White-Label Layer.
export function provisionAgencyChildWorkspace({
  parentWorkspaceId,
  parentPlanCode = 'free',
  existingChildCount = 0,
  childBrandName = '',
  childPlanCode = 'pro',
} = {}) {
  const parentPlan = getTruePlan(parentPlanCode);
  if (parentPlan.code !== 'agency') {
    return { ok: false, statusCode: 403, error: 'Agency plan is required to create client workspaces.' };
  }
  if (existingChildCount >= parentPlan.max_child_workspaces) {
    return { ok: false, statusCode: 400, error: 'Child workspace limit reached for this Agency plan.' };
  }
  const cleanName = String(childBrandName || '').trim();
  if (cleanName.length < 2) {
    return { ok: false, statusCode: 400, error: 'Client brand name is required.' };
  }
  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
  return {
    ok: true,
    statusCode: 201,
    child: {
      parent_workspace_id: Number(parentWorkspaceId),
      child_workspace_slug: slug,
      brand_name: cleanName,
      plan_code: getTruePlan(childPlanCode).code,
      status: 'provisioned_dark',
    },
  };
}

// Phase 3 #23: Trust Package (real healthz + migration state, [NEEDS YOUR WORDING] for legal slots).
export function buildTrustPackage({ health = null, latestMigration = null, dpaText = '', backupPolicyText = '' } = {}) {
  return {
    status_page: {
      healthy: typeof health?.ok === 'boolean' ? health.ok : null,
      database_connected: typeof health?.db_connected === 'boolean' ? health.db_connected : null,
      latest_migration: latestMigration === null || latestMigration === undefined ? null : Number(latestMigration),
      checked_at: new Date().toISOString(),
    },
    dpa_text: String(dpaText || '').trim() || '[NEEDS YOUR WORDING]',
    backup_policy_text: String(backupPolicyText || '').trim() || '[NEEDS YOUR WORDING]',
  };
}
