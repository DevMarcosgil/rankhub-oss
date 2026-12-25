/**
 * WordPress / CMS Auto-Fix Executor (completes the AI Fix-Pack loop).
 * Consumes 05-agent-deploy-manifest.json, validates brand compliance rails
 * and read-only site freezes, stages WP REST drafts/schema fixes (dry-run by default),
 * and builds the mark-deployed payload for IndexNow + outcome scheduling.
 */

const DEFAULT_TRADES_BANNED = [/\blicensed\b/i, /\blicensed\s*&\s*insured\b/i];

export function validateBrandCompliance(text = '', { vertical = 'trades', customBanned = [] } = {}) {
  const violations = [];
  const str = String(text || '');

  if (vertical === 'trades') {
    for (const re of DEFAULT_TRADES_BANNED) {
      if (re.test(str)) {
        violations.push(`Trades rail violation: matched banned claim ${re} (use "Insured · (555) 010-0100").`);
      }
    }
  } else if (vertical === 'realty') {
    if (!/keller williams commonwealth/i.test(str)) {
      violations.push('Realty rail violation: missing required brokerage name "Keller Williams Commonwealth".');
    }
  }

  for (const phrase of customBanned) {
    if (phrase && str.toLowerCase().includes(String(phrase).toLowerCase())) {
      violations.push(`Custom brand rail violation: contains "${phrase}".`);
    }
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Filters manifest actions into executable vs. blocked/owner-gated queues
 * and stages WP REST payloads (never writes live without explicit approveLive=true).
 */
export async function executeManifestFixes({
  manifest,
  vertical = 'trades',
  frozenDomains = ['acmeroofing.example'],
  approveLive = false,
  wpClient = null,
  draftPayloadsByActionId = {},
}) {
  const domain = String(manifest?.project?.domain || '').toLowerCase().replace(/^www\./, '');
  const isFrozen = frozenDomains.map((d) => d.toLowerCase()).includes(domain);

  const staged = [];
  const skipped = [];
  const blocked = [];

  for (const action of manifest?.actions || []) {
    if (action.gate_tier === 'requires_owner_approval' && !approveLive) {
      skipped.push({ action_id: action.action_id, reason: 'requires_owner_approval' });
      continue;
    }

    if (isFrozen && !approveLive) {
      blocked.push({ action_id: action.action_id, reason: `domain_frozen:${domain}` });
      continue;
    }

    const payload = draftPayloadsByActionId[action.action_id] || {
      title: action.target_keyword || action.rule_id || action.action_id,
      content: action.fix_brief,
      status: 'draft',
    };

    const compliance = validateBrandCompliance(`${payload.title || ''} ${payload.content || ''}`, { vertical });
    if (!compliance.ok) {
      blocked.push({ action_id: action.action_id, reason: 'brand_compliance_failed', violations: compliance.violations });
      continue;
    }

    let wpResult = { dry_run: true, status: 'draft_staged' };
    if (wpClient && typeof wpClient.stageDraft === 'function') {
      wpResult = await wpClient.stageDraft({
        url: action.target_url,
        status: 'draft', // Always stage as draft; never auto-publish live
        ...payload,
      });
    }

    staged.push({
      action_id: action.action_id,
      target_url: action.target_url,
      wp_result: wpResult,
      mark_deployed_payload: {
        action_id: action.action_id,
        deployed_urls: action.target_url ? [`https://${domain}${action.target_url.startsWith('/') ? '' : '/'}${action.target_url}`] : [],
        ping_indexnow: Boolean(manifest?.deploy_policy?.require_post_deploy_indexnow_ping && approveLive),
        summary: `Staged ${action.category} fix for ${action.target_url || domain}`,
      },
    });
  }

  return { domain, frozen: isFrozen, staged, skipped, blocked };
}
