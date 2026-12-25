// src/integrations/adapter-hub.js — Unified Ship-Dark Integration Adapter Hub
// Law 5: Build first, connect later. Every adapter ships OFF with zero live calls
// and enforces pre-flight env/compliance checks before any flip to live.

import { q } from '../db.js';
import { fail } from '../crm/store.js';

export const INTEGRATION_CATALOG = Object.freeze([
  { key: 'stripe_payments', label: 'Stripe Checkout & ACH', category: 'money', required_env: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'], compliance_gate: 'PCI / Terms accepted' },
  { key: 'plaid_bank_feeds', label: 'Plaid Bank Feeds (Books)', category: 'money', required_env: ['PLAID_CLIENT_ID', 'PLAID_SECRET'], compliance_gate: 'Bank read-only OAuth consent' },
  { key: 'quickbooks_sync', label: 'QuickBooks Online 2-Way', category: 'money', required_env: ['QBO_CLIENT_ID', 'QBO_CLIENT_SECRET'], compliance_gate: 'Chart-of-accounts mapping confirmed' },
  { key: 'twilio_comms', label: 'Twilio SMS & Voice', category: 'comms', required_env: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'], compliance_gate: 'A2P 10DLC campaign approved' },
  { key: 'tenant_screening', label: 'Tenant Screening Bureau', category: 'pm', required_env: ['SCREENING_API_KEY'], compliance_gate: 'Written applicant consent gate enabled' },
  { key: 'financing_lender', label: 'Homeowner Financing Webhooks', category: 'field', required_env: ['FINANCING_WEBHOOK_SECRET'], compliance_gate: '50% max progress draw rule active' },
]);

/**
 * Evaluates whether an adapter has every required env var present (never reads/returns secret values).
 */
export function evaluateAdapterPreflight(adapterKey, env = {}, { complianceApproved = false } = {}) {
  const spec = INTEGRATION_CATALOG.find((a) => a.key === String(adapterKey || '').trim().toLowerCase());
  if (!spec) fail(400, `Unknown integration adapter: ${adapterKey}`);

  const missingEnv = spec.required_env.filter((k) => !env || !String(env[k] || '').trim());
  const readyForLive = missingEnv.length === 0 && Boolean(complianceApproved);

  return {
    adapter_key: spec.key,
    label: spec.label,
    category: spec.category,
    mode: 'ship_dark',
    live_enabled: false,
    missing_env: missingEnv,
    compliance_gate: spec.compliance_gate,
    compliance_approved: Boolean(complianceApproved),
    ready_for_live: readyForLive,
  };
}

export function buildIntegrationReadinessMatrix(env = {}, approvedGates = {}) {
  return INTEGRATION_CATALOG.map((spec) =>
    evaluateAdapterPreflight(spec.key, env, { complianceApproved: Boolean(approvedGates[spec.key]) }),
  );
}

export async function recordAdapterPreflight(scope, result) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  await q(
    `INSERT INTO integration_adapter_states
      (workspace_id, project_id, adapter_key, mode, enabled, preflight_passed, last_preflight_json, updated_by)
     VALUES (?, ?, ?, 'ship_dark', 0, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       preflight_passed=VALUES(preflight_passed), last_preflight_json=VALUES(last_preflight_json), updated_by=VALUES(updated_by)`,
    [workspaceId, projectId, result.adapter_key, result.ready_for_live ? 1 : 0, JSON.stringify(result), userId],
  );
  return result;
}
