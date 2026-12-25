// Bridge to Existing RankHub CRM Workflows (src/crm/workflows.js) + Sealed Vault (src/vault.js)
// + Confidence-Gated HITL Approval helper (inspired by agent-autoloop + RankHub Law 6).

export function maskSecretValue(secret) {
  const s = String(secret || '');
  if (!s) return null;
  if (s.length <= 6) return '***';
  return `***${s.slice(-4)}`;
}

export function createCrmAndVaultBridge({ crmWorkflowsAdapter = null, vaultAdapter = null } = {}) {
  return {
    async triggerCrmWorkflow(scope, { crm_workflow_key, contact_id = null, payload = {} } = {}) {
      if (typeof crmWorkflowsAdapter === 'function') {
        const res = await crmWorkflowsAdapter(scope, { crm_workflow_key, contact_id, payload });
        return { bridge: 'src/crm/workflows.js', mode: 'live_bridged', ...res };
      }
      return {
        bridge: 'src/crm/workflows.js',
        mode: 'draft_simulated',
        crm_workflow_key: crm_workflow_key || 'unspecified',
        contact_id,
        queued: true,
      };
    },

    async resolveSealedCredential(scope, { credential_key } = {}) {
      if (!credential_key) {
        return { resolved: false, masked_preview: null, source: 'none' };
      }
      if (typeof vaultAdapter === 'function') {
        const raw = await vaultAdapter(scope, credential_key);
        return {
          resolved: Boolean(raw),
          masked_preview: maskSecretValue(raw),
          source: 'src/vault.js',
          // Never expose raw secret in execution run_data JSON
        };
      }
      return {
        resolved: false,
        masked_preview: null,
        source: 'vault_adapter_not_wired',
      };
    },
  };
}

export function evaluateConfidenceGate({ item = {}, minConfidence = 0.85, highRiskKeywords = ['safety', 'emergency', 'legal', 'refund', 'cancel'] } = {}) {
  const rawConf = item.confidence ?? item.ai_confidence ?? item.classification_confidence;
  const confidence = Number.isFinite(Number(rawConf)) ? Number(rawConf) : 0.5;
  const serialized = JSON.stringify(item).toLowerCase();
  const matchedRisk = highRiskKeywords.find((kw) => serialized.includes(String(kw).toLowerCase())) || null;

  const shouldPause = confidence < Number(minConfidence) || Boolean(matchedRisk);
  return {
    confidence,
    min_confidence: Number(minConfidence),
    high_risk_trigger: matchedRisk,
    should_pause_for_approval: shouldPause,
    reason: matchedRisk
      ? `High-risk signal (${matchedRisk}) requires 1-tap owner approval.`
      : confidence < Number(minConfidence)
        ? `Confidence ${confidence.toFixed(2)} below threshold ${Number(minConfidence).toFixed(2)}.`
        : 'Confidence meets auto-continue threshold.',
  };
}
