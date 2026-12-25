/**
 * RankHub / Vertical Agent — One-Button SEO, AI SEO (GEO) & GBP Fix Engine.
 * External pack (2026-12-09), adapted at intake against live main:
 *   - Actions persist to seo_fix_plan_actions (migration 715); the shipped seo_fix_actions
 *     table (migration 581, src/seo/fixit.js) is a different engine and is untouched.
 *   - Approval tokens are stored HASHED (sha256) in seo_fix_plans.approval_token_hash;
 *     the raw token is returned once at plan generation and never persisted.
 *   - No invented defaults: an alt-text action is only compiled when the audit item
 *     carries a proposed alt; schema priceRange passes through only when supplied;
 *     internal-link anchor text derives from the target path when not supplied.
 *   - Ship dark: adapters are constructed disabled unless SEO_WP_PUSH_ENABLED=1 and a
 *     project WordPress connection exists (wiring lives in the routes plugin).
 * Pure compiler + verifier are unit-tested in test/seo-fix-engine.pure.test.js.
 */
import crypto from 'node:crypto';

// ===========================================================================
// 1. PURE FIX-PLAN COMPILER (Audit Issues -> Typed Fix Actions + Verify Rules)
// ===========================================================================

export function compileFixActionsFromAudit({ domain, issues = [], targetCities = [], defaultOgImage = '' }) {
  const actions = [];
  const baseUrl = `https://${domain.replace(/^https?:\/\//, '').replace(/\/$/, '')}`;

  for (const item of issues) {
    const type = item.id || item.issue_code;

    if (type === 'http_error' || type === 'broken_internal_link') {
      actions.push({
        pillar: 'seo',
        action_type: 'redirect_301',
        adapter: 'wordpress_rest',
        risk_tier: 'safe_auto',
        target_url: item.broken_url || item.url,
        after_payload_json: {
          from_path: new URL(item.broken_url || item.url).pathname,
          to_path: item.redirect_target || '/',
          source_page_to_update: item.source_url || null,
        },
        verification_rule: { http_status: 301, location_contains: item.redirect_target || '/' },
      });
    }

    if (type === 'title_long' || type === 'title_repetition' || type === 'title_h1_mismatch') {
      const proposed = trimSeoTitle(item.proposed_title || item.current_title || '', 58);
      actions.push({
        pillar: 'seo',
        action_type: 'update_meta',
        adapter: 'wordpress_rest',
        risk_tier: 'safe_auto',
        target_url: item.url,
        after_payload_json: { rank_math_title: proposed },
        verification_rule: { http_status: 200, max_title_len: 60 },
      });
    }

    // No invented alt text: only compile when the audit itself proposes one.
    if (type === 'img_alt_missing' && item.proposed_alt) {
      actions.push({
        pillar: 'seo',
        action_type: 'set_alt',
        adapter: 'wordpress_rest',
        risk_tier: 'safe_auto',
        target_url: item.url,
        after_payload_json: {
          attachment_id: item.attachment_id || null,
          alt_text: item.proposed_alt,
        },
        verification_rule: { http_status: 200, no_empty_alt_for_attachment: item.attachment_id || true },
      });
    }

    if (type === 'orphan_page') {
      actions.push({
        pillar: 'seo',
        action_type: 'add_internal_link',
        adapter: 'wordpress_rest',
        risk_tier: 'safe_auto',
        target_url: item.hub_url || `${baseUrl}/`,
        after_payload_json: {
          link_href: new URL(item.url).pathname,
          anchor_text: item.anchor_text || anchorFromPath(new URL(item.url).pathname),
        },
        verification_rule: { http_status: 200, must_contain: [new URL(item.url).pathname] },
      });
    }

    if (type === 'og_missing' && defaultOgImage) {
      actions.push({
        pillar: 'seo',
        action_type: 'set_global_og_image',
        adapter: 'wordpress_rest',
        risk_tier: 'safe_auto',
        target_url: baseUrl,
        after_payload_json: { open_graph_image: defaultOgImage },
        verification_rule: { http_status: 200, must_contain: ['property="og:image"'] },
      });
    }

    if (type === 'schema_recommended_missing') {
      actions.push({
        pillar: 'geo_ai',
        action_type: 'patch_schema',
        adapter: 'wordpress_rest',
        risk_tier: 'safe_auto',
        target_url: baseUrl,
        after_payload_json: {
          geo: item.geo || null,
          priceRange: item.price_range || null,
          areaServed: targetCities,
          fallback_blog_image: defaultOgImage || null,
        },
        verification_rule: { http_status: 200, must_contain: ['GeoCoordinates'] },
      });
    }

    if (type === 'llms_txt_missing') {
      actions.push({
        pillar: 'geo_ai',
        action_type: 'upsert_llms_txt',
        adapter: 'wp_cli_ssh',
        risk_tier: 'safe_auto',
        target_url: `${baseUrl}/llms.txt`,
        after_payload_json: { target_cities: targetCities },
        verification_rule: { http_status: 200, must_contain: targetCities.slice(0, 2) },
      });
    }
  }

  return deduplicateActions(actions);
}

export function trimSeoTitle(title, maxLen = 58) {
  const clean = String(title || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1).replace(/\s+\S*$/, '').trim();
}

function anchorFromPath(pathname) {
  const last = pathname.split('/').filter(Boolean).pop() || '';
  const words = last.replace(/[-_]+/g, ' ').trim();
  return words ? words.replace(/\b\w/g, (c) => c.toUpperCase()) : 'Related local guide';
}

function deduplicateActions(actions) {
  const seen = new Set();
  return actions.filter((a) => {
    const key = `${a.action_type}::${a.target_url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ===========================================================================
// 2. JOB-TO-SEO FLYWHEEL (Completed Job -> Draft Job Log + Draft GBP Post +
//    Review SMS draft). Everything is a draft: nothing publishes or sends
//    without owner review.
// ===========================================================================

export function buildJobToSeoDraftBundle({ project, job, reviewUrl }) {
  const city = (job.city || '').trim();
  const service = (job.service_name || '').trim();
  const serviceOrRepair = service || 'repair';
  const customerFirst = (job.customer_first_name || 'there').trim();
  const slug = `job-log-${slugify(`${city}-${serviceOrRepair}-${job.id}`)}`;

  return {
    job_log_draft: {
      pillar: 'seo',
      action_type: 'draft_job_log',
      adapter: 'wordpress_rest',
      risk_tier: 'review_required',
      post_status: 'draft', // Never auto-publish without owner review
      slug,
      title: `Job Log: ${serviceOrRepair}${city ? ` in ${city}` : ''}`,
      linked_service_url: job.service_page_url || null,
      photo_ids: job.dated_photo_ids || [],
    },
    gbp_post_draft: {
      pillar: 'gbp',
      action_type: 'draft_gbp_post',
      adapter: 'gbp_api',
      risk_tier: 'review_required',
      summary: `Completed ${serviceOrRepair}${city ? ` in ${city}` : ''} with dated before-and-after photo documentation and a written verdict. Call or text ${project.phone || ''} for a straight read.`,
      call_to_action: 'CALL',
    },
    review_sms_draft: {
      pillar: 'gbp',
      action_type: 'queue_review_sms',
      adapter: 'internal_draft',
      risk_tier: 'review_required',
      body: `Hi ${customerFirst}, thanks for trusting ${project.name} with your ${serviceOrRepair}${city ? ` in ${city}` : ''}. If we took good care of you, a quick Google review mentioning ${city || 'your town'} and the repair helps neighbors find us: ${reviewUrl || ''}`,
    },
  };
}

function slugify(str) {
  return String(str).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// ===========================================================================
// 3. APPROVAL TOKENS (raw token returned once; only its sha256 is stored)
// ===========================================================================

export function newApprovalToken() {
  return crypto.randomBytes(16).toString('hex');
}

export function hashApprovalToken(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

export function approvalTokenMatches(raw, storedHash) {
  if (!raw || !storedHash) return false;
  const a = Buffer.from(hashApprovalToken(raw), 'hex');
  const b = Buffer.from(String(storedHash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ===========================================================================
// 4. PLUGGABLE WORDPRESS REST ADAPTER (Ship Dark by Default)
// ===========================================================================

export class WordPressRestAdapter {
  constructor({ siteUrl, username, appPassword, enabled = false, fetchImpl = fetch }) {
    this.siteUrl = siteUrl.replace(/\/$/, '');
    this.authHeader = username && appPassword
      ? 'Basic ' + Buffer.from(`${username}:${appPassword}`).toString('base64')
      : null;
    this.enabled = Boolean(enabled);
    this.fetch = fetchImpl;
  }

  async execute(action, { dryRun = true } = {}) {
    if (dryRun || !this.enabled) {
      return {
        status: 'dry_run_ok',
        dry_run: true,
        ship_dark_blocked: !dryRun && !this.enabled,
        diff: { target: action.target_url, action_type: action.action_type, payload: action.after_payload_json },
      };
    }

    if (!this.authHeader) {
      throw new Error('wp_rest_credentials_missing');
    }

    if (action.action_type === 'update_meta' && action.after_payload_json?.post_id) {
      const endpoint = `${this.siteUrl}/wp-json/wp/v2/pages/${action.after_payload_json.post_id}`;
      const beforeRes = await this.fetch(endpoint, { headers: { Authorization: this.authHeader } });
      const beforeSnapshot = await beforeRes.json();

      const res = await this.fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: this.authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ meta: action.after_payload_json }),
      });
      if (!res.ok) throw new Error(`wp_rest_error_${res.status}`);

      return { status: 'applied', before_snapshot: beforeSnapshot, after: await res.json() };
    }

    return { status: 'skipped', reason: `adapter_handler_pending_for_${action.action_type}` };
  }
}

// ===========================================================================
// 5. LIVE HTTP / HTML / JSON-LD VERIFIER (Post-Push Truth Check)
// ===========================================================================

export async function verifyFixActionLive(action, { fetchImpl = fetch } = {}) {
  const rule = action.verification_rule || { http_status: 200 };
  const res = await fetchImpl(action.target_url, { redirect: 'manual' });
  const body = res.status === 200 ? await res.text() : '';
  const failures = [];

  if (rule.http_status && res.status !== rule.http_status) {
    failures.push(`expected_status_${rule.http_status}_got_${res.status}`);
  }
  if (rule.location_contains) {
    const loc = res.headers.get('location') || '';
    if (!loc.includes(rule.location_contains)) {
      failures.push(`expected_location_containing_${rule.location_contains}_got_${loc}`);
    }
  }
  if (rule.max_title_len && body) {
    const m = body.match(/<title>([\s\S]*?)<\/title>/i);
    const title = m ? m[1].replace(/&amp;/g, '&').trim() : '';
    if (!title || title.length > rule.max_title_len) {
      failures.push(`title_len_${title.length}_exceeds_${rule.max_title_len}`);
    }
  }
  if (Array.isArray(rule.must_contain) && body) {
    for (const needle of rule.must_contain) {
      if (!body.includes(needle)) failures.push(`missing_expected_token_${needle}`);
    }
  }

  return { passed: failures.length === 0, status_code: res.status, failures };
}
