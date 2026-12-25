/**
 * Pack C — AI SEO Engine
 *
 * Non-negotiable rules enforced in code:
 *   1. Real data only: every stat/record MUST carry a verified `sourceLabel`
 *      from ALLOWED_REAL_SOURCES (DataForSEO, Search Console, GA4, server logs, or site content).
 *   2. Baseline before build: every category action requires a recorded baseline_id first.
 *   3. Ship dark: IndexNow push and GBP publishing default OFF (draft/queue only).
 *   4. Zero invented stats or costs.
 */

const PACK_C_FLAGS = Object.freeze({
  PACK_C_INDEXNOW_PUSH: false,
  PACK_C_GBP_AI_PUBLISH: false,
  PACK_C_OPTIMIZER_AUTO_APPLY: false
});

const ALLOWED_REAL_SOURCES = Object.freeze([
  'dataforseo',
  'search_console',
  'ga4',
  'server_logs',
  'site_content'
]);

const AI_SEO_CATEGORIES = Object.freeze([
  'query_fanout',
  'gbp_ai_source',
  'mention_graph',
  'entity_home_base',
  'citation_tiering',
  'indexnow_freshness',
  'ai_optimizer_v2',
  'crawler_access',
  'structured_data',
  'local_pack_ai',
  'content_extractability',
  'authority_proof',
  'referral_attribution',
  'share_of_model'
]);

const SUPPORTED_AI_ENGINES = Object.freeze([
  'google_ai_overviews',
  'chatgpt_search',
  'perplexity',
  'claude_search',
  'copilot'
]);

function isPackCFlagEnabled(flagName, env = process.env) {
  if (!(flagName in PACK_C_FLAGS)) return false;
  return String(env[flagName] || '').toLowerCase() === 'true';
}

function assertRealSource(sourceLabel) {
  const norm = String(sourceLabel || '').toLowerCase().trim();
  if (!ALLOWED_REAL_SOURCES.includes(norm)) {
    throw new Error('unverified_source_label_required');
  }
  return norm;
}

function assertBaselinePresent(baselineId) {
  const id = Number(baselineId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('baseline_required_before_build');
  }
  return id;
}

/**
 * AISEO-001: Query fan-out mapping per AI engine (extends existing fan-out storage).
 */
function buildQueryFanoutMap({ baselineId, seedQuery, aiEngine, subQueries = [], coveredUrls = [], sourceLabel }) {
  const verifiedBaseline = assertBaselinePresent(baselineId);
  const verifiedSource = assertRealSource(sourceLabel);
  if (!seedQuery || !String(seedQuery).trim()) throw new Error('seed_query_required');
  const engine = SUPPORTED_AI_ENGINES.includes(aiEngine) ? aiEngine : 'google_ai_overviews';
  const cleanSubs = (subQueries || []).map((q) => String(q).trim()).filter(Boolean);
  const coveredSet = new Set((coveredUrls || []).map((u) => String(u.query || '').toLowerCase().trim()));
  const gapQueries = cleanSubs.filter((q) => !coveredSet.has(q.toLowerCase()));
  return {
    ideaCode: 'AISEO-001',
    baselineId: verifiedBaseline,
    seedQuery: String(seedQuery).trim(),
    aiEngine: engine,
    subQueries: cleanSubs,
    coveredUrls,
    gapQueries,
    sourceLabel: verifiedSource
  };
}

/**
 * AISEO-053: GBP as AI source material — audit + draft fixes (never auto-published).
 */
const GBP_REQUIRED_AI_FIELDS = Object.freeze([
  'businessName',
  'primaryCategory',
  'serviceArea',
  'servicesList',
  'businessDescription',
  'phone',
  'websiteUrl',
  'hours'
]);

function auditGbpAsAiSource({ baselineId, gbpProfile = {}, sourceLabel = 'site_content' }) {
  const verifiedBaseline = assertBaselinePresent(baselineId);
  const verifiedSource = assertRealSource(sourceLabel);
  const missingFields = [];
  const draftFixes = [];
  for (const field of GBP_REQUIRED_AI_FIELDS) {
    const val = gbpProfile[field];
    const empty = val == null || (typeof val === 'string' && !val.trim()) || (Array.isArray(val) && val.length === 0);
    if (empty) {
      missingFields.push(field);
      draftFixes.push({
        field,
        status: 'draft_only',
        proposedValue: '[NEEDS YOUR WORDING]'
      });
    }
  }
  const presentCount = GBP_REQUIRED_AI_FIELDS.length - missingFields.length;
  const completenessScore = Math.round((presentCount / GBP_REQUIRED_AI_FIELDS.length) * 10000) / 100;
  return {
    ideaCode: 'AISEO-053',
    baselineId: verifiedBaseline,
    completenessScore,
    missingFields,
    draftFixes,
    sourceLabel: verifiedSource,
    publishStatus: 'draft_only',
    autoPublishAllowed: false
  };
}

/**
 * Citation source tiering + AISEO-037/038 Mention graph & tracker.
 */
const TIER_1_PATTERNS = [/\.gov$/i, /\.edu$/i, /bbb\.org$/i, /wikipedia\.org$/i, /wikidata\.org$/i];
const TIER_2_PATTERNS = [/chamber/i, /association/i, /news/i, /journal/i, /herald/i, /yelp\.com$/i, /angi\.com$/i];

function classifyCitationTier(domain) {
  const d = String(domain || '').toLowerCase().trim();
  if (!d) return 'tier_3';
  if (TIER_1_PATTERNS.some((re) => re.test(d))) return 'tier_1';
  if (TIER_2_PATTERNS.some((re) => re.test(d))) return 'tier_2';
  return 'tier_3';
}

function buildMentionRecord({ baselineId, sourceDomain, sourceUrl = null, mentionType = 'brand_mention', contextSnippet = null, sourceLabel }) {
  const verifiedBaseline = assertBaselinePresent(baselineId);
  const verifiedSource = assertRealSource(sourceLabel);
  if (!sourceDomain || !String(sourceDomain).trim()) throw new Error('source_domain_required');
  const domain = String(sourceDomain).toLowerCase().trim();
  return {
    ideaCodes: ['AISEO-037', 'AISEO-038'],
    baselineId: verifiedBaseline,
    sourceDomain: domain,
    sourceUrl: sourceUrl || null,
    mentionType: String(mentionType || 'brand_mention'),
    citationTier: classifyCitationTier(domain),
    contextSnippet: contextSnippet ? String(contextSnippet) : null,
    sourceLabel: verifiedSource
  };
}

/**
 * AISEO-042: Entity home base + sameAs web (JSON-LD generator using only supplied facts).
 */
function buildEntityHomeBase({ baselineId, canonicalUrl, entityName, entityType = 'LocalBusiness', sameAsUrls = [], telephone = null, sourceLabel = 'site_content' }) {
  const verifiedBaseline = assertBaselinePresent(baselineId);
  const verifiedSource = assertRealSource(sourceLabel);
  if (!canonicalUrl || !entityName) throw new Error('canonical_url_and_entity_name_required');
  const uniqueSameAs = Array.from(new Set((sameAsUrls || []).map((u) => String(u).trim()).filter((u) => /^https?:\/\//i.test(u))));
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': String(entityType || 'LocalBusiness'),
    '@id': `${String(canonicalUrl).replace(/\/$/, '')}/#organization`,
    name: String(entityName).trim(),
    url: String(canonicalUrl).trim(),
    sameAs: uniqueSameAs
  };
  if (telephone) jsonLd.telephone = String(telephone).trim();
  return {
    ideaCode: 'AISEO-042',
    baselineId: verifiedBaseline,
    canonicalUrl: String(canonicalUrl).trim(),
    entityName: String(entityName).trim(),
    entityType: String(entityType || 'LocalBusiness'),
    sameAsUrls: uniqueSameAs,
    schemaJsonLd: jsonLd,
    sourceLabel: verifiedSource
  };
}

/**
 * IndexNow Everywhere — queues URLs dark (push OFF by default).
 */
function queueIndexNowUrl({ targetUrl, changeReason = 'content_update', env = process.env }) {
  if (!targetUrl || !/^https?:\/\//i.test(String(targetUrl))) {
    throw new Error('valid_http_url_required');
  }
  const pushEnabled = isPackCFlagEnabled('PACK_C_INDEXNOW_PUSH', env);
  return {
    targetUrl: String(targetUrl).trim(),
    changeReason: String(changeReason || 'content_update'),
    status: pushEnabled ? 'ready_to_push' : 'queued_dark',
    livePushEnabled: pushEnabled
  };
}

/**
 * AI Optimizer Queue v2 (multi-engine, baseline-enforced, real-source labeled).
 */
function buildOptimizerQueueItem({ baselineId, categorySlug, ideaCode = null, targetUrl = null, targetEngines = SUPPORTED_AI_ENGINES, recommendedAction, sourceLabel }) {
  const verifiedBaseline = assertBaselinePresent(baselineId);
  const verifiedSource = assertRealSource(sourceLabel);
  if (!AI_SEO_CATEGORIES.includes(categorySlug)) throw new Error('invalid_ai_seo_category');
  if (!recommendedAction || !String(recommendedAction).trim()) throw new Error('recommended_action_required');
  const engines = (targetEngines || []).filter((e) => SUPPORTED_AI_ENGINES.includes(e));
  return {
    baselineId: verifiedBaseline,
    categorySlug,
    ideaCode: ideaCode || null,
    targetUrl: targetUrl || null,
    targetEngines: engines.length ? engines : ['google_ai_overviews'],
    recommendedAction: String(recommendedAction).trim(),
    sourceLabel: verifiedSource,
    status: 'draft'
  };
}

export {
  PACK_C_FLAGS,
  ALLOWED_REAL_SOURCES,
  AI_SEO_CATEGORIES,
  SUPPORTED_AI_ENGINES,
  isPackCFlagEnabled,
  assertRealSource,
  assertBaselinePresent,
  buildQueryFanoutMap,
  auditGbpAsAiSource,
  classifyCitationTier,
  buildMentionRecord,
  buildEntityHomeBase,
  queueIndexNowUrl,
  buildOptimizerQueueItem
};
