/**
 * Pack B — Future Register Engine ("Missing — code not built" lanes)
 *
 * Non-negotiable rules:
 *   1. Any row whose status starts with "Can't make" is strictly PARKED and
 *      blocked from activation/build (throws `cannot_build_parked_row`).
 *   2. Every outbound surface (Firecrawl live crawls, board automations,
 *      customer reschedule sends, external syncs) ships dark (flag OFF).
 *   3. Zero invented prices, rates, or metrics (pricing fields stay null).
 */

const PACK_B_FLAGS = Object.freeze({
  PACK_B_FIRECRAWL_LIVE: false,
  PACK_B_JN_AUTOMATION_LIVE: false,
  PACK_B_CC_TIMELINE_SHARE: false,
  PACK_B_JOBBER_RESCHEDULE_SEND: false,
  PACK_B_SEMRUSH_SCHEDULED_POLL: false
});

const PACK_B_LANES = Object.freeze([
  'gohighlevel',
  'jobnimbus',
  'bluebeam',
  'companycam',
  'semrush',
  'roofr',
  'firecrawl',
  'jobber',
  'cotality',
  'estimating',
  'proposals',
  'ros_grow'
]);

const CUSTOMER_CONTACT_LINE = 'Insured · (555) 010-0100';

function isPackBFlagEnabled(flagName, env = process.env) {
  if (!(flagName in PACK_B_FLAGS)) return false;
  return String(env[flagName] || '').toLowerCase() === 'true';
}

/**
 * Strictly classify a row from `future-needs-register.json`.
 * - Status beginning with "Can't make" -> parked (never buildable)
 * - Status "Missing — code not built" -> missing_buildable
 * - Anything else -> other_skipped
 */
function classifyFutureRegisterRow(row) {
  const rawStatus = String((row && row.status) || '').trim();
  const lower = rawStatus.toLowerCase();
  if (lower.startsWith("can't make") || lower.startsWith('cant make')) {
    return { statusBucket: 'parked_cant_make', isParked: true, buildable: false };
  }
  if (lower === 'missing — code not built' || lower === 'missing - code not built') {
    return { statusBucket: 'missing_buildable', isParked: false, buildable: true };
  }
  return { statusBucket: 'other_skipped', isParked: false, buildable: false };
}

function assertNotParked(row) {
  const cls = classifyFutureRegisterRow(row);
  if (cls.isParked) {
    throw new Error('cannot_build_parked_row');
  }
  return cls;
}

/**
 * Ingest verbatim rows from `future-needs-register.json` without inventing IDs.
 */
function importFutureRegisterJson(rows = []) {
  if (!Array.isArray(rows)) throw new Error('register_array_required');
  const buildable = [];
  const parked = [];
  const skipped = [];
  const laneCounts = {};

  for (const row of rows) {
    const cls = classifyFutureRegisterRow(row);
    const lane = String((row && row.lane) || 'unclassified').toLowerCase().trim();
    if (!laneCounts[lane]) laneCounts[lane] = { buildable: 0, parked: 0, skipped: 0 };
    const normalized = {
      registerRowId: String(row.id || row.rowId || ''),
      lane,
      featureTitle: String(row.title || row.feature || ''),
      rawStatus: String(row.status || ''),
      ...cls
    };
    if (cls.isParked) {
      parked.push(normalized);
      laneCounts[lane].parked += 1;
    } else if (cls.buildable) {
      buildable.push(normalized);
      laneCounts[lane].buildable += 1;
    } else {
      skipped.push(normalized);
      laneCounts[lane].skipped += 1;
    }
  }
  return { total: rows.length, buildable, parked, skipped, laneCounts };
}

/**
 * Firecrawl lane (7 missing rows) — dark queue builder for scrape/crawl/map/extract.
 */
const VALID_FIRECRAWL_MODES = Object.freeze(['scrape', 'crawl', 'map', 'extract']);

function queueFirecrawlJob({ jobMode = 'scrape', targetUrl, extractSchema = null, env = process.env }) {
  if (!targetUrl || !/^https?:\/\//i.test(String(targetUrl))) {
    throw new Error('valid_http_url_required');
  }
  const mode = VALID_FIRECRAWL_MODES.includes(jobMode) ? jobMode : 'scrape';
  const liveEnabled = isPackBFlagEnabled('PACK_B_FIRECRAWL_LIVE', env);
  return {
    jobMode: mode,
    targetUrl: String(targetUrl).trim(),
    extractSchema: extractSchema || null,
    status: liveEnabled ? 'ready_to_run' : 'queued_dark',
    liveCrawlEnabled: liveEnabled
  };
}

/**
 * Bluebeam missing-tier lane: slip-sheet revision merge helper.
 */
function slipSheetRevisionSet({ existingSheets = [], incomingSheets = [], nextRevisionLabel = 'Rev 1' }) {
  const bySheetNo = new Map();
  for (const s of (existingSheets || [])) {
    bySheetNo.set(String(s.sheetNumber), { ...s, superseded: false });
  }
  const replaced = [];
  for (const inc of (incomingSheets || [])) {
    const key = String(inc.sheetNumber);
    if (bySheetNo.has(key)) {
      replaced.push(key);
    }
    bySheetNo.set(key, {
      sheetNumber: key,
      title: String(inc.title || ''),
      revisionLabel: nextRevisionLabel,
      superseded: false
    });
  }
  return {
    revisionLabel: nextRevisionLabel,
    replacedSheetNumbers: replaced,
    sheets: Array.from(bySheetNo.values())
  };
}

/**
 * CompanyCam missing-tier lane: photo checklist & before/after pair builder.
 */
function buildPhotoChecklist({ title, items = [], beforeAfterPairs = [] }) {
  const normalizedItems = (items || []).map((item, idx) => ({
    index: idx + 1,
    label: String(item.label || `Item ${idx + 1}`),
    required: Boolean(item.required),
    completed: Boolean(item.completed),
    photoRef: item.photoRef || null
  }));
  const completedCount = normalizedItems.filter((i) => i.completed).length;
  return {
    title: String(title || 'Site Photo Checklist'),
    items: normalizedItems,
    beforeAfterPairs: (beforeAfterPairs || []).map((p) => ({
      label: String(p.label || 'Comparison'),
      beforeRef: p.beforeRef || null,
      afterRef: p.afterRef || null
    })),
    completionPct: normalizedItems.length ? Math.round((completedCount / normalizedItems.length) * 100) : 0,
    status: 'draft'
  };
}

/**
 * Semrush missing-tier lane: honest-limit keyword gap comparator (zero invented volume).
 */
function buildKeywordGapReport({ domainPrimary, competitorDomains = [], primaryKeywords = [], competitorKeywords = [] }) {
  if (!domainPrimary) throw new Error('primary_domain_required');
  const ownSet = new Set((primaryKeywords || []).map((k) => String(k).toLowerCase().trim()).filter(Boolean));
  const missingKeywords = [];
  const seen = new Set();
  for (const kw of (competitorKeywords || [])) {
    const norm = String(kw).toLowerCase().trim();
    if (norm && !ownSet.has(norm) && !seen.has(norm)) {
      seen.add(norm);
      missingKeywords.push(norm);
    }
  }
  return {
    auditKind: 'keyword_gap',
    domainPrimary: String(domainPrimary).toLowerCase().trim(),
    competitorDomains: (competitorDomains || []).map((d) => String(d).toLowerCase().trim()).filter(Boolean),
    sourceProvider: 'dataforseo',
    providerLimitNote: 'Comparison computed strictly from returned keyword sets; unreturned volumes are left null.',
    missingKeywords
  };
}

/**
 * Roofr/Jobber/Single-row extension builder (integer cents, null by default — zero invented prices).
 */
function buildLaneExtension({ lane, extensionKind, title, unitPriceCents = null, payload = {} }) {
  const cleanLane = String(lane || '').toLowerCase().trim();
  if (!PACK_B_LANES.includes(cleanLane)) throw new Error('invalid_pack_b_lane');
  const cents = (unitPriceCents === null || unitPriceCents === undefined)
    ? null
    : Math.trunc(Number(unitPriceCents));
  return {
    lane: cleanLane,
    extensionKind: String(extensionKind || 'template'),
    title: String(title || 'Untitled Extension'),
    unitPriceCents: cents,
    payload: payload || {},
    status: 'draft',
    contactLine: CUSTOMER_CONTACT_LINE
  };
}

export {
  PACK_B_FLAGS,
  PACK_B_LANES,
  CUSTOMER_CONTACT_LINE,
  VALID_FIRECRAWL_MODES,
  isPackBFlagEnabled,
  classifyFutureRegisterRow,
  assertNotParked,
  importFutureRegisterJson,
  queueFirecrawlJob,
  slipSheetRevisionSet,
  buildPhotoChecklist,
  buildKeywordGapReport,
  buildLaneExtension
};
