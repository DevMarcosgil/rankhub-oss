// Pack D — Phase 0: One True Plan Bundle, AI Cost Safety Harness,
// Telephony Provisioning Checklist (Ship Dark), Platform Super-Admin View.

export const PACK_D_FLAGS = Object.freeze({
  TELEPHONY_LIVE_ENABLED: false,
  REBILL_AUTO_CHARGE_ENABLED: false,
  MCP_EXTERNAL_LIVE_ENABLED: false,
  FLOW_AUTO_SEND_ENABLED: false,
  WORKSHOP_PROD_WRITE_ENABLED: false,
});

// Single source of truth for plans (flat per workspace, NO credit meter, NO per-seat pricing).
export const TRUE_PLAN_BUNDLE = Object.freeze({
  free: Object.freeze({
    code: 'free',
    name: 'Free',
    monthly_price_cents: 0,
    billing_model: 'flat_workspace',
    credit_meter: false,
    per_seat_pricing: false,
    max_child_workspaces: 0,
    apps: Object.freeze(['today', 'jobs', 'schedule', 'customers', 'capture', 'all_tools']),
    limits: Object.freeze({ ai_daily_cap_cents: 100, ai_request_cap_cents: 25, ai_workspace_monthly_cap_cents: 500 }),
  }),
  pro: Object.freeze({
    code: 'pro',
    name: 'Pro',
    monthly_price_cents: 4900,
    billing_model: 'flat_workspace',
    credit_meter: false,
    per_seat_pricing: false,
    max_child_workspaces: 0,
    apps: Object.freeze(['today', 'jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow', 'ask', 'all_tools']),
    limits: Object.freeze({ ai_daily_cap_cents: 500, ai_request_cap_cents: 75, ai_workspace_monthly_cap_cents: 2500 }),
  }),
  agency: Object.freeze({
    code: 'agency',
    name: 'Agency',
    monthly_price_cents: 14900,
    billing_model: 'flat_workspace',
    credit_meter: false,
    per_seat_pricing: false,
    max_child_workspaces: 25,
    apps: Object.freeze(['today', 'jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow', 'ask', 'all_tools']),
    limits: Object.freeze({ ai_daily_cap_cents: 1500, ai_request_cap_cents: 150, ai_workspace_monthly_cap_cents: 7500 }),
  }),
});

export function getTruePlan(planCode = 'free') {
  const key = String(planCode || 'free').trim().toLowerCase();
  return TRUE_PLAN_BUNDLE[key] || TRUE_PLAN_BUNDLE.free;
}

// Legacy app grants reconcile directly from TRUE_PLAN_BUNDLE (single source of truth).
export function resolveLegacyAppGrants(planCode = 'free') {
  const plan = getTruePlan(planCode);
  const allApps = ['today', 'jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow', 'ask', 'all_tools'];
  const grants = {};
  for (const appKey of allApps) {
    grants[appKey] = plan.apps.includes(appKey);
  }
  return {
    plan_code: plan.code,
    monthly_price_cents: plan.monthly_price_cents,
    billing_model: plan.billing_model,
    credit_meter: false,
    per_seat_pricing: false,
    grants,
  };
}

// Phase 0 #2: AI Cost Safety Proof Harness + Cost Ledger evaluator.
export function evaluateAiCostCap({
  planCode = 'free',
  requestCostCents = 0,
  daySpendCents = 0,
  workspaceMonthlySpendCents = 0,
} = {}) {
  const plan = getTruePlan(planCode);
  const reqCents = Math.max(0, Math.round(Number(requestCostCents) || 0));
  const dayCents = Math.max(0, Math.round(Number(daySpendCents) || 0));
  const wsCents = Math.max(0, Math.round(Number(workspaceMonthlySpendCents) || 0));

  if (reqCents > plan.limits.ai_request_cap_cents) {
    return {
      allowed: false,
      cap_type: 'per_request',
      attempted_cents: reqCents,
      cap_cents: plan.limits.ai_request_cap_cents,
      message: 'This request is larger than the single-request safety limit.',
    };
  }
  if (dayCents + reqCents > plan.limits.ai_daily_cap_cents) {
    return {
      allowed: false,
      cap_type: 'per_day',
      attempted_cents: dayCents + reqCents,
      cap_cents: plan.limits.ai_daily_cap_cents,
      message: 'Today’s workspace AI safety limit has been reached.',
    };
  }
  if (wsCents + reqCents > plan.limits.ai_workspace_monthly_cap_cents) {
    return {
      allowed: false,
      cap_type: 'per_workspace',
      attempted_cents: wsCents + reqCents,
      cap_cents: plan.limits.ai_workspace_monthly_cap_cents,
      message: 'This workspace’s monthly AI safety limit has been reached.',
    };
  }
  return {
    allowed: true,
    cap_type: 'none',
    attempted_cents: reqCents,
    cap_cents: plan.limits.ai_workspace_monthly_cap_cents,
    remaining_daily_cents: plan.limits.ai_daily_cap_cents - (dayCents + reqCents),
    remaining_monthly_cents: plan.limits.ai_workspace_monthly_cap_cents - (wsCents + reqCents),
  };
}

export function runAiCostSafetyProofHarness(planCode = 'free') {
  const plan = getTruePlan(planCode);
  const stubProviderCalls = [];
  const invokeStub = (label, costCents, daySpend, wsSpend) => {
    const decision = evaluateAiCostCap({
      planCode: plan.code,
      requestCostCents: costCents,
      daySpendCents: daySpend,
      workspaceMonthlySpendCents: wsSpend,
    });
    if (decision.allowed) {
      stubProviderCalls.push({ label, costCents });
    }
    return decision;
  };

  const perRequestTrip = invokeStub('over_req', plan.limits.ai_request_cap_cents + 1, 0, 0);
  const perDayTrip = invokeStub('over_day', 10, plan.limits.ai_daily_cap_cents - 5, 0);
  const perWorkspaceTrip = invokeStub('over_ws', 10, 0, plan.limits.ai_workspace_monthly_cap_cents - 5);
  const safeCall = invokeStub('safe_ok', 5, 0, 0);

  return {
    plan_code: plan.code,
    all_caps_fired:
      !perRequestTrip.allowed &&
      perRequestTrip.cap_type === 'per_request' &&
      !perDayTrip.allowed &&
      perDayTrip.cap_type === 'per_day' &&
      !perWorkspaceTrip.allowed &&
      perWorkspaceTrip.cap_type === 'per_workspace' &&
      safeCall.allowed,
    results: { perRequestTrip, perDayTrip, perWorkspaceTrip, safeCall },
    stub_provider_calls_executed: stubProviderCalls.length,
  };
}

// Phase 0 #3: Telephony Provisioning Checklist (Ship Dark, plain-English states, zero env var names).
export function buildTelephonyChecklist({
  connected = false,
  stepNumberAttached = false,
  stepA2p10dlc = false,
  stepWebhooksRegistered = false,
  stepLiveTestPassed = false,
  liveEnabled = PACK_D_FLAGS.TELEPHONY_LIVE_ENABLED,
} = {}) {
  const isLive = Boolean(liveEnabled && connected);
  return {
    live_enabled: isLive,
    status_label: isLive ? 'Phone calling is connected' : 'Phone calling isn’t connected yet',
    steps: [
      {
        key: 'number_attached',
        label: 'Attach your business phone number',
        done: Boolean(stepNumberAttached),
        status_text: stepNumberAttached ? 'Number attached' : 'Waiting for a business number',
      },
      {
        key: 'a2p_10dlc',
        label: 'Complete business texting registration',
        done: Boolean(stepA2p10dlc),
        status_text: stepA2p10dlc ? 'Registration submitted' : 'Not started yet',
      },
      {
        key: 'webhooks_registered',
        label: 'Connect call and text notifications',
        done: Boolean(stepWebhooksRegistered),
        status_text: stepWebhooksRegistered ? 'Notifications linked' : 'Not connected yet',
      },
      {
        key: 'live_test',
        label: 'Run a test call and text',
        done: Boolean(stepLiveTestPassed),
        status_text: stepLiveTestPassed ? 'Test passed' : 'Ready after setup steps finish',
      },
    ],
  };
}

// Phase 0 #4: Platform Super-Admin View (separate platform role, read-only Today view, audit-logged).
export function buildSuperAdminWorkspaceSummary(workspaces = [], auditLog = []) {
  return {
    role_required: 'platform_super_admin',
    impersonation_enabled: false,
    workspace_count: workspaces.length,
    workspaces: workspaces.map((w) => ({
      workspace_id: w.workspace_id,
      name: w.name,
      plan_code: getTruePlan(w.plan_code).code,
      health_flag: w.health_flag || 'healthy',
      active_jobs: Number(w.active_jobs || 0),
      support_notes_count: Number(w.support_notes_count || 0),
    })),
    recent_audit_reads: auditLog.slice(-20),
  };
}
