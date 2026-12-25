/**
 * Wave 3 — Owner Decisions & Staged Dark-Flag Activation Engine
 * Rules:
 * - All 4 Proposal Cover owner settings default NULL (never invented).
 * - Unresolved [NEEDS YOUR WORDING] placeholders block live activation.
 * - All 6 dark flags default OFF (0) and require staging_verified === true before enabling.
 * - Tenant isolation enforced via (workspace_id, project_id).
 */

// Server-only registrations must never enter the user-writable key set.
export const AI_CAPS_FLAG = Object.freeze({
  key: 'AI_WORKSPACE_CAPS', label: 'Limit AI costs for each business and show current usage in Billing', defaultEnabled: false, serverOnly: true,
});

export const CLOSURE_FLAG = Object.freeze({
  key: 'one_wave_closure', env: 'ONE_WAVE_CLOSURE', defaultEnabled: false, serverOnly: true,
  label: 'One-Wave Closure', description: 'Connect the extra business tools without sending reminders or publishing changes.',
});

// Operator opt-in. Enabling this never grants a role permission to decide.
export const APPROVAL_FLAG = Object.freeze({
  key: 'ROS_APPROVAL_DECISIONS', label: 'Record property owner decisions and see their history in ROS', defaultEnabled: false, serverOnly: true,
});

export const ESTIMATE_BRAND_FLAG = Object.freeze({
  key: 'FIELD_ESTIMATE_BRAND', label: 'Use the company letterhead on private Field estimate PDFs', defaultEnabled: false, serverOnly: true,
});

export const RECEPTIONIST_PLAN_FLAG = Object.freeze({
  key: 'receptionist_paid_plan', env: 'RECEPTIONIST_PAID_PLAN', defaultEnabled: false, serverOnly: true,
  label: 'Check the paid plan before answering calls after the free trial',
});

export const WAVE3_DARK_FLAGS = Object.freeze([
  { key: 'jobber_booking_hub', label: 'Jobber Booking & Client Hub', defaultEnabled: false },
  { key: 'quote_followup_drafts', label: 'Quote Follow-Up Drafts', defaultEnabled: false },
  { key: 'gbp_ai_drafts', label: 'GBP AI Optimizer Drafts', defaultEnabled: false },
  { key: 'indexnow_push', label: 'IndexNow Live Push', defaultEnabled: false },
  { key: 'firecrawl_live', label: 'Firecrawl Live Crawl', defaultEnabled: false },
  { key: 'seo_fix_engine_live', label: 'SEO Fix Engine Live Push', defaultEnabled: false },
]);

// App navigation uses the same staged rollout records without changing the Wave 3 matrix.
export const ROS_SHELL_FLAG = Object.freeze({
  key: 'ros_guarded_shell', env: 'ROS_GUARDED_SHELL', label: 'ROS navigation', defaultEnabled: false,
  description: 'Use the same business switcher and Classic button on Today, the app library and app pages.',
});
export const WORKFLOW_FLAGS = Object.freeze([
  { key: 'crm_workflow_switcher', env: 'CRM_WORKFLOW_SWITCHER', setting: 'workflowSwitcher', label: 'Workflow switcher',
    description: 'Jump between workflows without leaving the editor.' },
  { key: 'crm_workflow_panel_resize', env: 'CRM_WORKFLOW_PANEL_RESIZE', setting: 'workflowPanelResize', label: 'Adjustable editing panel',
    description: 'Drag the side panel wider or use the arrow keys to make more room for a step.' },
]);
// Operational switches are additional limits, kept separate from project approvals.
function delivery(key, label, description, available = () => true) {
  return Object.freeze({ key, label, description, delivery: true, available });
}
export const DELIVERY_FLAGS = Object.freeze([
  delivery('crm_outbound_email', 'CRM email delivery', 'Conversation, campaign, workflow, test and document email. Account security messages are unaffected.'),
  delivery('crm_outbound_sms', 'Outbound SMS', 'Texts and replies sent through the Phone message queue.', c => c.sendEnabled && c.twilioEnabled),
  delivery('crm_outbound_whatsapp', 'Outbound WhatsApp', 'Phone messages through Twilio or Meta.', c => c.sendEnabled && (c.twilioEnabled || c.whatsappEnabled)),
  delivery('crm_outbound_calls', 'Outbound calls', 'Staff and workflow calls, transfers and browser dialing. Incoming calls are unaffected.', c => c.twilioEnabled),
  delivery('crm_workflow_email', 'Workflow email', 'The Send Email step also needs CRM email delivery and the outbound email setting. Document steps use CRM email delivery.', c => c.workflowEmailSend),
  delivery('crm_workflow_webhooks', 'CRM webhooks', 'Signed endpoint deliveries, custom workflow requests and retries.'),
  delivery('crm_workflow_code', 'Workflow code', 'Run custom code steps in workflows.', c => c.codeEnabled),
  delivery('crm_workflow_analytics', 'Workflow analytics', 'Send workflow events to Google Analytics.', c => c.analyticsEnabled),
  delivery('crm_workflow_google_ads', 'Workflow Google Ads', 'Send workflow conversions to Google Ads.', c => c.googleAdsEnabled),
  delivery('crm_workflow_meta', 'Workflow Meta events', 'Update Facebook audiences and report conversions.', c => c.metaEnabled),
  delivery('crm_workflow_sheets', 'Workflow Google Sheets', 'Read and change spreadsheets from workflow steps.', c => c.sheetsEnabled),
  delivery('crm_workflow_apps', 'Workflow app connectors', 'Run workflow steps using connected apps.', c => c.appConnectors),
]);

// Only named display preferences are passed through to the interface.
// The server still controls route registration, credentials, security, publishing, sends and spend.
export const WORKSPACE_FLAGS = Object.freeze([
  ROS_SHELL_FLAG, ...WORKFLOW_FLAGS,
  { key: 'crm_call_recording_player', env: 'CRM_CALL_RECORDING_PLAYER', setting: 'callRecordingPlayer',
    label: 'Call recording playback', description: 'Show recordings on calls and conversations. Turning this off hides playback and download links. It does not start or stop recording.' },
  { key: 'crm_thread_card_peek', env: 'CRM_THREAD_CARD_PEEK', setting: 'threadCardPeek',
    label: 'Conversation details', description: 'Expand invoices and appointments inside a customer conversation. Existing access rules apply.' },
  { key: 'crm_thread_card_actions', env: 'CRM_THREAD_CARD_ACTIONS', setting: 'threadCardActions',
    label: 'Conversation actions', description: 'Let authorized staff manage appointments and invoices from conversations. Invoice actions require financial editing access.' },
  { key: 'crm_workflow_shortcuts', env: 'CRM_WORKFLOW_SHORTCUTS', setting: 'workflowShortcuts',
    label: 'Workflow keyboard shortcuts', description: 'Use the keyboard to copy and move steps in the editor.' },
  { key: 'crm_launchpad_channels', env: 'CRM_LAUNCHPAD_CHANNELS', setting: 'launchpadChannels',
    label: 'Connection checklist', description: 'Show payment, social, phone and domain setup steps in Launchpad.' },
  { key: 'crm_launchpad_playbooks', env: 'CRM_LAUNCHPAD_PLAYBOOKS', setting: 'launchpadPlaybooks',
    label: 'Trade-specific setup', description: 'Sort Launchpad tasks by trade when a business has a matching playbook.' },
  { key: 'crm_launchpad_nudges', env: 'CRM_LAUNCHPAD_NUDGES', setting: 'launchpadNudges',
    label: 'Setup reminders', description: 'Show unfinished setup steps and the mobile app prompt. Personal dismissals are kept.' },
  { key: 'crm_review_wizard', env: 'CRM_REVIEW_WIZARD', setting: 'reviewWizard',
    label: 'Review setup guide', description: 'Show a guided setup tab in Reputation. Changing this switch never sends a review request.' },
  { key: 'crm_reputation_overview', env: 'CRM_REPUTATION_OVERVIEW', setting: 'reputationOverviewW73',
    label: 'Reputation trends', description: 'Compare review activity over a date range on the Reputation overview.' },
  { key: 'crm_rental_grid', env: 'CRM_RENTAL_GRID', setting: 'rentalGrid',
    label: 'Rental calendar', description: 'Show the rental grid in calendar setup. Existing stays are kept.' },
  ...DELIVERY_FLAGS,
]);

export const PANEL_FLAG = Object.freeze({
  key: 'feature_toggle_panel', env: 'FEATURE_TOGGLE_PANEL', label: 'Feature switches', defaultEnabled: false,
  description: 'Let business owners review and change the available switches.', serverOnly: true,
});
export const CONTRACTOR_FLAGS = Object.freeze([
  { key: 'billing_email', env: 'BILLING_EMAIL_ENABLED', label: 'Transactional billing email to verified owners', defaultEnabled: false, serverOnly: true },
  { key: 'billing_lifecycle', env: 'BILLING_LIFECYCLE_ENABLED', label: 'Owner-requested subscription reminders', defaultEnabled: false, serverOnly: true },
  { key: 'contractor_onboarding', env: 'CONTRACTOR_ONBOARDING', label: 'Contractor setup', defaultEnabled: false, serverOnly: true },
  { key: 'contractor_google_profile', env: 'CONTRACTOR_GOOGLE_PROFILE', label: 'Business Profile consent during setup', defaultEnabled: false, serverOnly: true },
  { key: 'crm_twilio_voice_ai', env: 'CRM_TWILIO_VOICE_AI', label: 'Allow approved inbound phone answers', defaultEnabled: false, serverOnly: true },
]);
export const PHONE_RUNBOOK_FLAG = Object.freeze({
  key: 'TELEPHONY_RUNBOOK', label: 'Let the operator check phone setup for an authorized business', serverOnly: true, defaultEnabled: false,
});
export const WORK_LOG_EVIDENCE_FLAG = Object.freeze({
  key: 'ros_work_log_evidence', env: 'ROS_WORK_LOG_EVIDENCE', label: 'Explain work log outcomes and include evidence in exports',
  serverOnly: true, defaultEnabled: false,
});
export const PROJECT_FLAGS = Object.freeze([ROS_SHELL_FLAG, ...WORKFLOW_FLAGS]);
const DOMAIN_FLAGS = [
  { key: 'vertical_agent_landing', env: 'VERTICAL_AGENT_LANDING', label: 'Contractor introduction', defaultEnabled: false, serverOnly: true },
  { key: 'vertical_agent_home', env: 'VERTICAL_AGENT_HOME', label: 'Show the new home on the new domain', defaultEnabled: false, serverOnly: true },
  { key: 'vertical_agent_redirect', env: 'VERTICAL_AGENT_REDIRECT', label: 'Move verified guest homepage visits only', defaultEnabled: false, serverOnly: true },
];
const TWIN_FLAGS = [
  { key: 'AI_TWIN_STUDIO', env: 'AI_TWIN_STUDIO', label: 'Owner video studio in Grow', serverOnly: true, defaultEnabled: false },
  { key: 'AI_TWIN_RENDER', env: 'AI_TWIN_RENDER', label: 'Allow confirmed renders for verified presenters', serverOnly: true, defaultEnabled: false },
];
// The deployment allowlist and verified operator session are required. Never expose its contents.
export const PLATFORM_SUPPORT_FLAG = Object.freeze({
  key: 'PLATFORM_ADMIN_USER_IDS', label: 'Allow approved staff to review customer access', defaultEnabled: false, serverOnly: true,
});
const AGENCY_FLAGS = [
  {key:'agency_self_serve',env:'AGENCY_SELF_SERVE',label:'Agency owner setup',serverOnly:true,defaultEnabled:false},
  {key:'public_trust_center',env:'PUBLIC_TRUST_CENTER',label:'Trust center and service documents',serverOnly:true,defaultEnabled:false},
];
export const BILLING_FLAGS = Object.freeze([
  { key: 'billing_stripe_enabled', env: 'BILLING_STRIPE_ENABLED', label: 'Hosted billing and approved usage requests', defaultEnabled: false, serverOnly: true },
  { key: 'billing_stripe_live', env: 'BILLING_STRIPE_LIVE', label: 'Real hosted payments', defaultEnabled: false, serverOnly: true },
]);
export const LAUNCH_FLAGS = Object.freeze([...BILLING_FLAGS, ...AGENCY_FLAGS, ...DOMAIN_FLAGS, ...WAVE3_DARK_FLAGS, PHONE_RUNBOOK_FLAG, ...PROJECT_FLAGS, AI_CAPS_FLAG, PANEL_FLAG, CLOSURE_FLAG, ...CONTRACTOR_FLAGS, ...TWIN_FLAGS, PLATFORM_SUPPORT_FLAG, WORK_LOG_EVIDENCE_FLAG, RECEPTIONIST_PLAN_FLAG]);
const VALID_FLAG_KEYS = new Set(LAUNCH_FLAGS.filter((f) => !f.serverOnly).map((f) => f.key));
const PLACEHOLDER_REGEX = /\[NEEDS YOUR WORDING\]/i;

export function assertScope(ctx) {
  const wsId = Number(ctx?.workspace_id);
  const projId = Number(ctx?.project_id);
  if (!Number.isInteger(wsId) || wsId <= 0 || !Number.isInteger(projId) || projId <= 0) {
    const err = new Error('workspace_and_project_required');
    err.statusCode = 400;
    throw err;
  }
  return { workspace_id: wsId, project_id: projId, user_id: ctx?.user_id ? Number(ctx.user_id) : null };
}

export function createDefaultOwnerSettings(ctx) {
  const scope = assertScope(ctx);
  return {
    workspace_id: scope.workspace_id,
    project_id: scope.project_id,
    target_margin_bps: null,
    payment_terms_text: null,
    default_labor_rate_cents: null,
    show_line_item_prices: null,
    placeholder_wording_resolved: false,
  };
}

export function validateOwnerSettingsUpdate(input = {}) {
  const next = {};

  if (input.target_margin_bps !== undefined) {
    if (input.target_margin_bps === null) {
      next.target_margin_bps = null;
    } else if (!Number.isInteger(input.target_margin_bps) || input.target_margin_bps < 0 || input.target_margin_bps > 9500) {
      throw new Error('invalid_target_margin_bps');
    } else {
      next.target_margin_bps = input.target_margin_bps;
    }
  }

  if (input.payment_terms_text !== undefined) {
    if (input.payment_terms_text === null) {
      next.payment_terms_text = null;
    } else {
      const text = String(input.payment_terms_text).trim();
      if (PLACEHOLDER_REGEX.test(text)) {
        throw new Error('unresolved_placeholder_wording');
      }
      next.payment_terms_text = text || null;
    }
  }

  if (input.default_labor_rate_cents !== undefined) {
    if (input.default_labor_rate_cents === null) {
      next.default_labor_rate_cents = null;
    } else if (!Number.isInteger(input.default_labor_rate_cents) || input.default_labor_rate_cents < 0) {
      throw new Error('invalid_default_labor_rate_cents');
    } else {
      next.default_labor_rate_cents = input.default_labor_rate_cents;
    }
  }

  if (input.show_line_item_prices !== undefined) {
    if (input.show_line_item_prices === null) {
      next.show_line_item_prices = null;
    } else {
      next.show_line_item_prices = Boolean(input.show_line_item_prices);
    }
  }

  if (input.placeholder_wording_resolved !== undefined) {
    next.placeholder_wording_resolved = Boolean(input.placeholder_wording_resolved);
  }

  return next;
}

export function scanCopyForPlaceholders(copyMap = {}) {
  const unresolvedKeys = [];
  for (const [key, val] of Object.entries(copyMap)) {
    if (typeof val === 'string' && PLACEHOLDER_REGEX.test(val)) {
      unresolvedKeys.push(key);
    }
  }
  return {
    ok: unresolvedKeys.length === 0,
    unresolvedKeys,
  };
}

export function evaluateOwnerReadiness(settings = {}) {
  const missing = [];
  if (!Number.isInteger(settings.target_margin_bps)) missing.push('target_margin_bps');
  if (!settings.payment_terms_text || PLACEHOLDER_REGEX.test(settings.payment_terms_text)) missing.push('payment_terms_text');
  if (!Number.isInteger(settings.default_labor_rate_cents)) missing.push('default_labor_rate_cents');
  if (typeof settings.show_line_item_prices !== 'boolean') missing.push('show_line_item_prices');
  if (!settings.placeholder_wording_resolved) missing.push('placeholder_wording_resolved');

  return {
    ready: missing.length === 0,
    missing,
  };
}

export function createInitialFlagMatrix(ctx) {
  const scope = assertScope(ctx);
  return WAVE3_DARK_FLAGS.map((f) => ({
    workspace_id: scope.workspace_id,
    project_id: scope.project_id,
    flag_key: f.key,
    label: f.label,
    is_enabled: false,
    staging_verified: false,
    staging_verified_at: null,
    flipped_at: null,
  }));
}

export function transitionDarkFlag(flagRecord, { enable, stagingVerified, userId, nowIso = new Date().toISOString() }) {
  if (!flagRecord || !VALID_FLAG_KEYS.has(flagRecord.flag_key)) {
    throw new Error('unknown_flag_key');
  }
  if (!Number.isInteger(Number(userId)) || Number(userId) <= 0) {
    throw new Error('user_id_required');
  }

  const next = { ...flagRecord };

  if (stagingVerified === true && !next.staging_verified) {
    next.staging_verified = true;
    next.staging_verified_at = nowIso;
    next.staging_verified_by_user_id = Number(userId);
  }

  if (enable === true) {
    if (!next.staging_verified) {
      const err = new Error(`staging_verification_required_for_${next.flag_key}`);
      err.code = 'STAGING_REQUIRED';
      err.statusCode = 409;
      throw err;
    }
    next.is_enabled = true;
    next.flipped_at = nowIso;
    next.flipped_by_user_id = Number(userId);
  } else if (enable === false) {
    next.is_enabled = false;
    next.flipped_at = nowIso;
    next.flipped_by_user_id = Number(userId);
  }

  return next;
}
