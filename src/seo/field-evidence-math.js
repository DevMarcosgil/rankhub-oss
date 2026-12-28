// Pure math, PII firewall, SHA-256 provenance, attribution, readiness scoring, and
// protocol builders for the 2029 Field-to-Search & Agentic Bridge (SEO_FIELD_2029).
// Never touches the database, network, or Node built-in types so it widens the
// tsconfig.json checkJs money ratchet under "types": []. Never invents prices: samples
// below MIN_K_ANONYMITY (5) return insufficient_sample with band = null.

export const MIN_K_ANONYMITY = 5;
export const MIN_CITY_PROOF_JOBS = 3;

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/**
 * Pure-JS FIPS 180-4 SHA-256 hex digest (UTF-8 encoded) with zero imports.
 * @param {string} input
 * @returns {string}
 */
export function sha256Hex(input) {
  const bytes = new TextEncoder().encode(String(input ?? ''));
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0; let b = h1; let c = h2; let d = h3;
    let e = h4; let f = h5; let g = h6; let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

/**
 * Exact half-away-from-zero (half-up for positives) BigInt integer division.
 * @param {bigint} n
 * @param {bigint} d
 * @returns {bigint}
 */
export function roundDiv(n, d) {
  if (d === 0n) return 0n;
  const neg = (n < 0n) !== (d < 0n);
  const absN = n < 0n ? -n : n;
  const absD = d < 0n ? -d : d;
  const q = (absN * 2n + absD) / (2n * absD);
  return neg ? -q : q;
}

/**
 * Formats integer cents as plain decimal dollars ("450.00") without locale commas.
 * @param {bigint | number | string} cents
 * @returns {string}
 */
export function centsToDecimal(cents) {
  const v = BigInt(cents ?? 0);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const dollars = abs / 100n;
  const rem = String(abs % 100n).padStart(2, '0');
  return `${neg ? '-' : ''}${dollars}.${rem}`;
}

/**
 * Formats integer cents as display USD ("$450.00").
 * @param {bigint | number | string} cents
 * @returns {string}
 */
export function formatUsd(cents) {
  const v = BigInt(cents ?? 0);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const dollars = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const rem = String(abs % 100n).padStart(2, '0');
  return `${neg ? '-' : ''}$${dollars}.${rem}`;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[ .-]?)?(?:\([2-9]\d{2}\)[ .-]?\d{3}[ .-]?\d{4}|\b[2-9]\d{2}[ .-]?\d{3}[ .-]?\d{4}\b)/g;
const ADDRESS_RE = /\b\d{1,6}\s+[A-Z0-9][A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Ln|Lane|Ct|Court|Blvd|Boulevard|Way|Ter|Terrace|Cir|Circle|Pl|Place|Pkwy|Parkway|Hwy|Highway)\b\.?/gi;

/**
 * Detects emails, 10/11-digit phone numbers, or street house-number patterns.
 * @param {string} text
 * @returns {boolean}
 */
export function containsPii(text) {
  const s = String(text ?? '');
  EMAIL_RE.lastIndex = 0;
  PHONE_RE.lastIndex = 0;
  ADDRESS_RE.lastIndex = 0;
  return EMAIL_RE.test(s) || PHONE_RE.test(s) || ADDRESS_RE.test(s);
}

/**
 * Scrubs emails, phones, and street house-number patterns from evidence copy.
 * @param {string} text
 * @returns {string}
 */
export function scrubEvidenceText(text) {
  return String(text ?? '')
    .replace(EMAIL_RE, '[redacted-email]')
    .replace(PHONE_RE, '[redacted-phone]')
    .replace(ADDRESS_RE, '[redacted-address]')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * @typedef {object} PriceSample
 * @property {number | string} estimateId
 * @property {bigint | number | string} totalCents
 * @property {bigint | number | string} quantityMilli
 * @property {string} periodDay
 */

/**
 * Computes k-anonymous (n >= MIN_K_ANONYMITY) unit-price quartiles in BigInt cents
 * plus a deterministic SHA-256 provenance digest independent of input order.
 * @param {PriceSample[]} samples
 * @param {{ unitCode?: string, city?: string, state?: string, serviceLabel?: string }} [meta]
 */
export function computeFieldPriceBand(samples, meta = {}) {
  const unitCode = String(meta.unitCode || 'SQ').trim().toUpperCase().slice(0, 16) || 'SQ';
  const city = scrubEvidenceText(meta.city || '').slice(0, 100);
  const state = scrubEvidenceText(meta.state || '').slice(0, 100);
  const serviceLabel = scrubEvidenceText(meta.serviceLabel || 'Local Service').slice(0, 120) || 'Local Service';

  const valid = [];
  for (const row of Array.isArray(samples) ? samples : []) {
    const total = BigInt(row?.totalCents ?? 0);
    const qtyMilli = BigInt(row?.quantityMilli ?? 0);
    if (total <= 0n || qtyMilli <= 0n) continue;
    const rate = roundDiv(total * 1000n, qtyMilli);
    if (rate <= 0n) continue;
    const day = String(row?.periodDay || '').slice(0, 10);
    valid.push({
      estimateId: String(row?.estimateId ?? ''),
      totalCents: total,
      quantityMilli: qtyMilli,
      unitRateCents: rate,
      periodDay: /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : '',
    });
  }

  if (valid.length < MIN_K_ANONYMITY) {
    return {
      status: /** @type {'insufficient_sample'} */ ('insufficient_sample'),
      count: valid.length,
      required: MIN_K_ANONYMITY,
      unitCode,
      city,
      state,
      serviceLabel,
      periodStart: '',
      periodEnd: '',
      band: null,
      provenanceHash: '',
    };
  }

  const rates = valid.map((v) => v.unitRateCents).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const n = rates.length;
  const q1Idx = Math.max(0, Math.ceil(n * 0.25) - 1);
  const q3Idx = Math.max(0, Math.ceil(n * 0.75) - 1);
  const median = n % 2 === 1
    ? rates[(n - 1) / 2]
    : roundDiv(rates[n / 2 - 1] + rates[n / 2], 2n);
  const totalQuantityMilli = valid.reduce((acc, v) => acc + v.quantityMilli, 0n);
  const days = valid.map((v) => v.periodDay).filter(Boolean).sort();
  const periodStart = days[0] || '';
  const periodEnd = days[days.length - 1] || '';

  const canonicalIds = valid
    .map((v) => `${v.estimateId}:${v.totalCents}:${v.quantityMilli}:${v.unitRateCents}:${v.periodDay}`)
    .sort()
    .join(',');
  const digestPayload = [
    'rankhub-field-evidence-v1',
    city.toLowerCase(),
    state.toLowerCase(),
    serviceLabel.toLowerCase(),
    unitCode,
    String(n),
    periodStart,
    periodEnd,
    canonicalIds,
  ].join('|');

  return {
    status: /** @type {'ok'} */ ('ok'),
    count: n,
    required: MIN_K_ANONYMITY,
    unitCode,
    city,
    state,
    serviceLabel,
    periodStart,
    periodEnd,
    band: {
      minUnitCents: rates[0],
      q1UnitCents: rates[q1Idx],
      medianUnitCents: median,
      q3UnitCents: rates[q3Idx],
      maxUnitCents: rates[n - 1],
      totalQuantityMilli,
    },
    provenanceHash: sha256Hex(digestPayload),
  };
}

export const ACQUISITION_SURFACES = Object.freeze([
  'ai_chatgpt',
  'ai_perplexity',
  'ai_google_mode',
  'ai_claude',
  'ai_copilot',
  'ai_booking',
  'ai_voice_receptionist',
  'pros_agent_card',
  'public_estimator',
  'google_local_pack',
  'google_organic',
  'bing_organic',
  'paid_ads',
  'direct_referral',
  'unclassified',
]);

export const SURFACE_LABELS = Object.freeze({
  ai_chatgpt: 'ChatGPT Search',
  ai_perplexity: 'Perplexity AI',
  ai_google_mode: 'Google AI Mode',
  ai_claude: 'Claude Search',
  ai_copilot: 'Microsoft Copilot',
  ai_booking: 'AI Booking (ReserveAction)',
  ai_voice_receptionist: 'AI Voice Intake',
  pros_agent_card: 'Agent Card (/pros/)',
  public_estimator: 'Instant Estimator',
  google_local_pack: 'Google Maps / Local Pack',
  google_organic: 'Google Organic SEO',
  bing_organic: 'Bing Organic',
  paid_ads: 'Paid Ads / LSA',
  direct_referral: 'Direct / Referral',
  unclassified: 'Unclassified',
});

/**
 * Maps free-text lead_source / channel values to one of 15 canonical 2029 surfaces.
 * @param {string} raw
 * @returns {string}
 */
export function classifyAcquisitionSurface(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'unclassified';
  if (/ai[-_ ]booking|\/api\/ai-booking\/|reserveaction/.test(s)) return 'ai_booking';
  if (/phone_receptionist|ai voice intake|voice intake|receptionist/.test(s)) return 'ai_voice_receptionist';
  if (/chatgpt|openai|oai-search/.test(s)) return 'ai_chatgpt';
  if (/perplexity/.test(s)) return 'ai_perplexity';
  if (/ai mode|ai overview|google ai|\baio\b/.test(s)) return 'ai_google_mode';
  if (/\bclaude\b|anthropic/.test(s)) return 'ai_claude';
  if (/copilot/.test(s)) return 'ai_copilot';
  if (/agent card|agent\.json|\/pros\/|llms\.txt|a2a/.test(s)) return 'pros_agent_card';
  if (/instant estimator|estimator widget|\/estimate\//.test(s)) return 'public_estimator';
  if (/google maps|gbp|google business|local pack|maps/.test(s)) return 'google_local_pack';
  if (/\bads\b|\blsa\b|ppc|adwords|meta ads|facebook ads|paid/.test(s)) return 'paid_ads';
  if (/bing/.test(s)) return 'bing_organic';
  if (/google|organic|seo/.test(s)) return 'google_organic';
  if (/referral|word of mouth|repeat|direct/.test(s)) return 'direct_referral';
  return 'unclassified';
}

/**
 * Aggregates Search & AI surface funnel metrics from jobs -> locked estimates RCV ->
 * signed proposals -> posted Books income -> marketing spend in BigInt cents and bp.
 * Jobs with countLead === false credit cross-period Books revenue without inflating period leads.
 * @param {{
 *   jobs?: Array<{ id?: number | string, leadSource?: string, estimatedRcvCents?: bigint | number | string, signedProposalCents?: bigint | number | string, postedRevenueCents?: bigint | number | string, isWon?: boolean, countLead?: boolean }>,
 *   spend?: Array<{ channel?: string, spendCents?: bigint | number | string }>,
 * }} input
 */
export function computeSurfaceAttribution({ jobs = [], spend = [] } = {}) {
  /** @type {Map<string, { surface: string, label: string, leads: number, won: number, estimatedRcvCents: bigint, signedProposalCents: bigint, postedRevenueCents: bigint, spendCents: bigint }>} */
  const buckets = new Map();
  const ensure = (surface) => {
    let row = buckets.get(surface);
    if (!row) {
      row = {
        surface,
        label: SURFACE_LABELS[surface] || surface,
        leads: 0,
        won: 0,
        estimatedRcvCents: 0n,
        signedProposalCents: 0n,
        postedRevenueCents: 0n,
        spendCents: 0n,
      };
      buckets.set(surface, row);
    }
    return row;
  };

  for (const job of jobs) {
    const b = ensure(classifyAcquisitionSurface(job?.leadSource || ''));
    const countLead = job?.countLead !== false;
    if (countLead) {
      b.leads += 1;
      if (job?.isWon) b.won += 1;
    }
    b.estimatedRcvCents += BigInt(job?.estimatedRcvCents ?? 0);
    b.signedProposalCents += BigInt(job?.signedProposalCents ?? 0);
    b.postedRevenueCents += BigInt(job?.postedRevenueCents ?? 0);
  }
  for (const s of spend) {
    const b = ensure(classifyAcquisitionSurface(s?.channel || ''));
    b.spendCents += BigInt(s?.spendCents ?? 0);
  }

  const surfaces = [...buckets.values()]
    .map((b) => ({
      ...b,
      closeRateBp: b.leads > 0 ? Number(roundDiv(BigInt(b.won) * 10000n, BigInt(b.leads))) : null,
      realizationBp: b.signedProposalCents > 0n ? Number(roundDiv(b.postedRevenueCents * 10000n, b.signedProposalCents)) : null,
      costPerLeadCents: b.leads > 0 && b.spendCents > 0n ? roundDiv(b.spendCents, BigInt(b.leads)) : null,
      netRoiBp: b.spendCents > 0n ? Number(roundDiv((b.postedRevenueCents - b.spendCents) * 10000n, b.spendCents)) : null,
    }))
    .sort((a, b) => (a.postedRevenueCents === b.postedRevenueCents ? b.leads - a.leads : a.postedRevenueCents < b.postedRevenueCents ? 1 : -1));

  const totals = surfaces.reduce(
    (acc, r) => ({
      leads: acc.leads + r.leads,
      won: acc.won + r.won,
      estimatedRcvCents: acc.estimatedRcvCents + r.estimatedRcvCents,
      signedProposalCents: acc.signedProposalCents + r.signedProposalCents,
      postedRevenueCents: acc.postedRevenueCents + r.postedRevenueCents,
      spendCents: acc.spendCents + r.spendCents,
    }),
    { leads: 0, won: 0, estimatedRcvCents: 0n, signedProposalCents: 0n, postedRevenueCents: 0n, spendCents: 0n },
  );

  return {
    surfaces,
    totals: {
      ...totals,
      closeRateBp: totals.leads > 0 ? Number(roundDiv(BigInt(totals.won) * 10000n, BigInt(totals.leads))) : null,
      netRoiBp: totals.spendCents > 0n ? Number(roundDiv((totals.postedRevenueCents - totals.spendCents) * 10000n, totals.spendCents)) : null,
    },
  };
}

/**
 * Scales a k-anonymous snapshot's Q1 / median / Q3 unit prices to a target quantity in milli-units.
 * @param {any} snapshot
 * @param {bigint | number | string} quantityMilli
 */
export function scalePriceBandForQuantity(snapshot, quantityMilli) {
  if (!snapshot) return null;
  let qty;
  try { qty = BigInt(quantityMilli ?? 0); } catch { return null; }
  if (qty <= 0n) return null;
  const q1 = BigInt(snapshot.q1_unit_cents ?? snapshot.q1UnitCents ?? 0);
  const med = BigInt(snapshot.median_unit_cents ?? snapshot.medianUnitCents ?? 0);
  const q3 = BigInt(snapshot.q3_unit_cents ?? snapshot.q3UnitCents ?? 0);
  if (q1 <= 0n || med <= 0n || q3 <= 0n) return null;
  return {
    unitCode: String(snapshot.unit_code || snapshot.unitCode || 'SQ').toUpperCase(),
    quantityMilli: qty,
    lowCents: roundDiv(q1 * qty, 1000n),
    medianCents: roundDiv(med * qty, 1000n),
    highCents: roundDiv(q3 * qty, 1000n),
  };
}

/**
 * Computes k-anonymous (n >= MIN_CITY_PROOF_JOBS) city geo-proof counts and deterministic SHA-256 digest.
 * @param {Array<{ jobId?: number | string, periodDay?: string, lockedEstimateId?: number | string | null, photoHashes?: string[], stages?: string[], verifiedMeasureCount?: number }>} jobs
 * @param {{ city?: string, state?: string, serviceLabel?: string, gateVerified?: boolean }} [meta]
 */
export function computeCityWorkProof(jobs, meta = {}) {
  const city = scrubEvidenceText(meta.city || '').slice(0, 100);
  const state = scrubEvidenceText(meta.state || '').slice(0, 100);
  const serviceLabel = scrubEvidenceText(meta.serviceLabel || 'Local Service').slice(0, 120) || 'Local Service';
  const rows = Array.isArray(jobs) ? jobs : [];
  if (rows.length < MIN_CITY_PROOF_JOBS) {
    return {
      status: /** @type {'insufficient_sample'} */ ('insufficient_sample'),
      jobCount: rows.length,
      required: MIN_CITY_PROOF_JOBS,
      city,
      state,
      serviceLabel,
      periodStart: '',
      periodEnd: '',
      lockedEstimateCount: 0,
      photoCount: 0,
      beforeAfterCount: 0,
      verifiedMeasureCount: 0,
      gateVerified: !!meta.gateVerified,
      stageBreakdown: {},
      provenanceHash: '',
    };
  }

  let lockedEstimateCount = 0;
  let photoCount = 0;
  let beforeAfterCount = 0;
  let verifiedMeasureCount = 0;
  /** @type {Record<string, number>} */
  const stageBreakdown = {};
  /** @type {string[]} */
  const allHashes = [];
  /** @type {string[]} */
  const days = [];
  /** @type {string[]} */
  const canonicalJobs = [];

  for (const j of rows) {
    const day = String(j?.periodDay || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.push(day);
    if (j?.lockedEstimateId != null && String(j.lockedEstimateId) !== '') lockedEstimateCount += 1;
    const pHashes = Array.isArray(j?.photoHashes)
      ? j.photoHashes.map((h) => String(h || '').trim().toLowerCase()).filter((h) => /^[0-9a-f]{64}$/.test(h)).sort()
      : [];
    photoCount += pHashes.length;
    for (const h of pHashes) allHashes.push(h);
    const stList = Array.isArray(j?.stages) ? j.stages.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean) : [];
    const stSet = new Set(stList);
    if (stSet.has('before') && stSet.has('after')) beforeAfterCount += 1;
    for (const st of stList) stageBreakdown[st] = (stageBreakdown[st] || 0) + 1;
    const vm = Math.max(0, Number(j?.verifiedMeasureCount || 0));
    verifiedMeasureCount += vm;
    canonicalJobs.push(`${j?.jobId ?? ''}:${j?.lockedEstimateId ?? ''}:${day}:${vm}:${pHashes.join('.')}`);
  }

  days.sort();
  canonicalJobs.sort();
  allHashes.sort();
  const periodStart = days[0] || '';
  const periodEnd = days[days.length - 1] || '';
  const gateVerified = !!meta.gateVerified;
  const payload = [
    'rankhub-city-proof-v1',
    city.toLowerCase(),
    state.toLowerCase(),
    serviceLabel.toLowerCase(),
    String(rows.length),
    String(lockedEstimateCount),
    String(photoCount),
    String(verifiedMeasureCount),
    gateVerified ? '1' : '0',
    periodStart,
    periodEnd,
    canonicalJobs.join(','),
  ].join('|');

  return {
    status: /** @type {'ok'} */ ('ok'),
    jobCount: rows.length,
    required: MIN_CITY_PROOF_JOBS,
    city,
    state,
    serviceLabel,
    periodStart,
    periodEnd,
    lockedEstimateCount,
    photoCount,
    beforeAfterCount,
    verifiedMeasureCount,
    gateVerified,
    stageBreakdown,
    provenanceHash: sha256Hex(payload),
  };
}

/**
 * Checks snapshot age (>180 days) and median price drift (>=10.00%) versus live locked estimates.
 * @param {{ snapshot: any, liveBand?: any, asOfDay?: string }} input
 */
export function detectSnapshotDrift({ snapshot, liveBand = null, asOfDay = new Date().toISOString().slice(0, 10) }) {
  const endStr = String(snapshot?.period_end || snapshot?.periodEnd || '').slice(0, 10);
  const asOfMs = Date.parse(`${String(asOfDay).slice(0, 10)}T00:00:00Z`);
  const endMs = /^\d{4}-\d{2}-\d{2}$/.test(endStr) ? Date.parse(`${endStr}T00:00:00Z`) : NaN;
  const ageDays = Number.isFinite(asOfMs) && Number.isFinite(endMs) ? Math.max(0, Math.floor((asOfMs - endMs) / 86400000)) : 0;
  const staleAge = ageDays > 180;
  const snapMed = BigInt(snapshot?.median_unit_cents ?? snapshot?.medianUnitCents ?? 0);
  const liveMed = liveBand?.status === 'ok' && liveBand?.band ? BigInt(liveBand.band.medianUnitCents ?? 0) : 0n;
  const driftBp = snapMed > 0n && liveMed > 0n ? Number(roundDiv((liveMed - snapMed) * 10000n, snapMed)) : null;
  const priceDrift = driftBp != null && Math.abs(driftBp) >= 1000;
  return { ageDays, staleAge, driftBp, priceDrift, needsRefresh: staleAge || priceDrift };
}

/**
 * Deterministic 0..100 score across 5 dimensions of 2029 Agentic Quote Readiness.
 * @param {{
 *   searchBotsReady?: boolean,
 *   profilePublic?: boolean,
 *   profileComplete?: boolean,
 *   llmsValid?: boolean,
 *   agentCardEnabled?: boolean,
 *   approvedSnapshotCount?: number,
 *   approvedCityProofCount?: number,
 *   hasEstimatorOrBookingUrl?: boolean,
 * }} input
 */
export function scoreAgenticReadiness(input = {}) {
  const aiCrawlerPts = input.searchBotsReady ? 20 : 0;
  const entityPts = (input.profilePublic ? 10 : 0) + (input.profileComplete ? 10 : 0);
  const discoveryPts = (input.llmsValid ? 10 : 0) + (input.agentCardEnabled ? 10 : 0);
  const approvedCount = Math.max(0, Number(input.approvedSnapshotCount || 0));
  const cityProofCount = Math.max(0, Number(input.approvedCityProofCount || 0));
  const proofPts = (approvedCount >= 2 || (approvedCount >= 1 && cityProofCount >= 1))
    ? 25
    : approvedCount === 1
      ? 15
      : cityProofCount >= 1
        ? 10
        : 0;
  const intakePts = input.hasEstimatorOrBookingUrl ? 15 : 0;

  const gaps = [];
  if (!input.searchBotsReady) gaps.push('Allow live AI search bots (OAI-SearchBot, PerplexityBot, Claude-SearchBot, Bingbot) in robots.txt.');
  if (!input.profilePublic) gaps.push('Enable the public business profile under Settings -> Public profile.');
  if (!input.profileComplete) gaps.push('Complete tagline, service area, phone, and services on the public business profile.');
  if (!input.llmsValid) gaps.push('Ensure the project llms.txt draft contains heading, summary, sections, and absolute links.');
  if (!input.agentCardEnabled) gaps.push('Turn on opt-in Agent Discovery (/pros/<domain>/llms.txt and agent.json).');
  if (approvedCount === 0) gaps.push('Mine and approve at least 1 k-anonymous (n>=5) local estimate price band.');
  else if (approvedCount === 1 && cityProofCount === 0) gaps.push('Approve a second service or city estimate band for full proof coverage (25/25).');
  if (!input.hasEstimatorOrBookingUrl) gaps.push('Configure an Instant Estimator or booking link so buyer agents can request a quote.');

  return {
    score: aiCrawlerPts + entityPts + discoveryPts + proofPts + intakePts,
    maxScore: 100,
    dimensions: {
      aiCrawlerAccess: { points: aiCrawlerPts, max: 20, label: 'AI crawler access' },
      entityProfile: { points: entityPts, max: 20, label: 'Public entity profile' },
      machineDiscovery: { points: discoveryPts, max: 20, label: 'llms.txt & agent.json' },
      verifiedPriceProof: { points: proofPts, max: 25, label: 'Verified estimate proof' },
      quoteIntake: { points: intakePts, max: 15, label: 'Actionable quote intake' },
    },
    gaps,
  };
}

/**
 * Normalizes a domain to bare lowercase hostname.
 * @param {string} raw
 * @returns {string}
 */
function bareDomain(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '').replace(/^www\./, '');
}

/**
 * Escapes HTML text safely.
 * @param {any} value
 * @returns {string}
 */
function escHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Builds Schema.org HomeAndConstructionBusiness + Offer + UnitPriceSpecification JSON-LD
 * using only approved k-anonymous snapshot data and public profile fields.
 * @param {{ profile?: any, snapshot: any, appUrl?: string }} input
 */
export function buildFieldEvidenceJsonLd({ profile = {}, snapshot, appUrl = 'https://ops.example.com' }) {
  const domain = bareDomain(profile.domain || '');
  const cleanApp = String(appUrl || '').replace(/\/+$/, '');
  const orgId = domain ? `${cleanApp}/pros/${domain}/#business` : `${cleanApp}/#business`;
  const area = scrubEvidenceText([snapshot.city, snapshot.state].filter(Boolean).join(', ') || profile.service_area || '');
  const unitCode = String(snapshot.unit_code || 'SQ').toUpperCase();
  const minP = centsToDecimal(snapshot.q1_unit_cents);
  const medP = centsToDecimal(snapshot.median_unit_cents);
  const maxP = centsToDecimal(snapshot.q3_unit_cents);

  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'HomeAndConstructionBusiness',
        '@id': orgId,
        name: scrubEvidenceText(profile.name || domain || 'Local Service Provider'),
        ...(domain ? { url: `https://${domain}/` } : {}),
        ...(profile.phone ? { telephone: String(profile.phone).trim() } : {}),
        ...(area ? { areaServed: area } : {}),
      },
      {
        '@type': 'Offer',
        itemOffered: {
          '@type': 'Service',
          name: scrubEvidenceText(snapshot.service_label || 'Service'),
          provider: { '@id': orgId },
          ...(area ? { areaServed: area } : {}),
        },
        priceSpecification: {
          '@type': 'UnitPriceSpecification',
          priceCurrency: 'USD',
          price: medP,
          minPrice: minP,
          maxPrice: maxP,
          unitCode,
          unitText: `per ${unitCode}`,
          validFrom: String(snapshot.period_start || '').slice(0, 10),
          validThrough: String(snapshot.period_end || '').slice(0, 10),
          description: `Historical interquartile range from ${Number(snapshot.sample_count)} locked estimates (SHA-256: ${String(snapshot.provenance_sha256 || '').slice(0, 16)}…).`,
        },
      },
    ],
  };
}

/**
 * Builds a single combined JSON-LD @graph covering all approved price bands and city proofs.
 * @param {{ profile?: any, snapshots?: any[], cityProofs?: any[], appUrl?: string }} input
 */
export function buildCombinedEvidenceJsonLd({ profile = {}, snapshots = [], cityProofs = [], appUrl = 'https://ops.example.com' }) {
  const domain = bareDomain(profile.domain || '');
  const cleanApp = String(appUrl || '').replace(/\/+$/, '');
  const orgId = domain ? `${cleanApp}/pros/${domain}/#business` : `${cleanApp}/#business`;
  /** @type {any[]} */
  const graph = [
    {
      '@type': 'HomeAndConstructionBusiness',
      '@id': orgId,
      name: scrubEvidenceText(profile.name || domain || 'Local Service Provider'),
      ...(domain ? { url: `https://${domain}/` } : {}),
      ...(profile.phone ? { telephone: String(profile.phone).trim() } : {}),
      ...(profile.service_area ? { areaServed: scrubEvidenceText(profile.service_area) } : {}),
    },
  ];
  for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
    const ld = buildFieldEvidenceJsonLd({ profile, snapshot, appUrl });
    const offer = ld['@graph'].find((n) => n['@type'] === 'Offer');
    if (offer) graph.push(offer);
  }
  for (const cp of Array.isArray(cityProofs) ? cityProofs : []) {
    const area = scrubEvidenceText([cp.city, cp.state].filter(Boolean).join(', '));
    graph.push({
      '@type': 'Dataset',
      name: `${scrubEvidenceText(cp.service_label)} — ${area || 'Local'} Completed Work Proof`,
      creator: { '@id': orgId },
      temporalCoverage: `${String(cp.period_start || '').slice(0, 10)}/${String(cp.period_end || '').slice(0, 10)}`,
      description: `${Number(cp.job_count)} completed jobs, ${Number(cp.photo_count)} hashed photos, ${Number(cp.verified_measure_count)} final vendor measurements (SHA-256: ${String(cp.provenance_sha256 || '').slice(0, 16)}…).`,
    });
  }
  return { '@context': 'https://schema.org', '@graph': graph };
}

/**
 * Builds an embeddable, PII-free HTML answer block with JSON-LD for WordPress drafts.
 * @param {{ profile?: any, snapshot: any, cityProof?: any, estimatorUrl?: string, bookingUrl?: string, appUrl?: string }} input
 * @returns {string}
 */
export function buildVerifiedAnswerBlockHtml({ profile = {}, snapshot, cityProof = null, estimatorUrl = '', bookingUrl = '', appUrl = 'https://ops.example.com' }) {
  const area = scrubEvidenceText([snapshot.city, snapshot.state].filter(Boolean).join(', ') || profile.service_area || '');
  const label = scrubEvidenceText(snapshot.service_label || 'Local Service');
  const q1 = formatUsd(snapshot.q1_unit_cents);
  const q3 = formatUsd(snapshot.q3_unit_cents);
  const med = formatUsd(snapshot.median_unit_cents);
  const unit = String(snapshot.unit_code || 'SQ').toUpperCase();
  const period = `${String(snapshot.period_start || '').slice(0, 10)} to ${String(snapshot.period_end || '').slice(0, 10)}`;
  const ld = buildFieldEvidenceJsonLd({ profile, snapshot, appUrl });
  const parts = [
    `<section class="verified-local-price-band">`,
    `<h2>${escHtml(label)}${area ? ` Cost in ${escHtml(area)}` : ''}</h2>`,
    `<p>Based on <strong>${Number(snapshot.sample_count)} locked estimates</strong> (${escHtml(period)}), typical pricing runs <strong>${escHtml(q1)}–${escHtml(q3)} per ${escHtml(unit)}</strong> (median <strong>${escHtml(med)} per ${escHtml(unit)}</strong>).</p>`,
  ];
  if (cityProof) {
    parts.push(`<p>Local work proof: <strong>${Number(cityProof.job_count)} completed jobs</strong> with ${Number(cityProof.photo_count)} hashed site photos and ${Number(cityProof.before_after_count || 0)} before/after pairs${cityProof.verified_measure_count ? ` plus ${Number(cityProof.verified_measure_count)} third-party measurements` : ''}.</p>`);
  }
  parts.push(`<p><small>Historical de-identified range (SHA-256: ${escHtml(String(snapshot.provenance_sha256 || '').slice(0, 16))}). Actual quotes depend on site inspection and scope.</small></p>`);
  if (estimatorUrl) parts.push(`<p><a href="${escHtml(estimatorUrl)}">Request an instant estimate</a></p>`);
  if (bookingUrl) parts.push(`<p><a href="${escHtml(bookingUrl)}">Schedule an inspection</a></p>`);
  parts.push(`<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`);
  parts.push(`</section>`);
  return parts.join('\n');
}

/**
 * Builds the public machine-readable proof feed served at /pros/<domain>/proof.json.
 * @param {{ profile?: any, snapshots?: any[], cityProofs?: any[], gateSummary?: any, aiBookingFeed?: any, appUrl?: string }} input
 */
export function buildPublicProofFeed({ profile = {}, snapshots = [], cityProofs = [], gateSummary = null, aiBookingFeed = null, appUrl = 'https://ops.example.com' }) {
  const domain = bareDomain(profile.domain || '');
  const cleanApp = String(appUrl || '').replace(/\/+$/, '');
  return {
    schema_version: 'rankhub-proof-feed-v1',
    name: scrubEvidenceText(profile.name || domain || 'Local Service Business'),
    domain,
    service_area: scrubEvidenceText(profile.service_area || ''),
    profile_url: `${cleanApp}/pros/${domain}/`,
    evidence_jsonld_url: `${cleanApp}/pros/${domain}/evidence.jsonld`,
    price_bands: (Array.isArray(snapshots) ? snapshots : []).map((s) => ({
      id: Number(s.id),
      city: scrubEvidenceText(s.city || ''),
      state: scrubEvidenceText(s.state || ''),
      service_label: scrubEvidenceText(s.service_label || ''),
      unit_code: String(s.unit_code || 'SQ'),
      sample_count: Number(s.sample_count),
      period_start: String(s.period_start || '').slice(0, 10),
      period_end: String(s.period_end || '').slice(0, 10),
      q1_unit_cents: Number(s.q1_unit_cents),
      median_unit_cents: Number(s.median_unit_cents),
      q3_unit_cents: Number(s.q3_unit_cents),
      currency: 'USD',
      provenance_sha256: String(s.provenance_sha256 || ''),
    })),
    city_proofs: (Array.isArray(cityProofs) ? cityProofs : []).map((c) => ({
      id: Number(c.id),
      city: scrubEvidenceText(c.city || ''),
      state: scrubEvidenceText(c.state || ''),
      service_label: scrubEvidenceText(c.service_label || ''),
      job_count: Number(c.job_count),
      locked_estimate_count: Number(c.locked_estimate_count || 0),
      photo_count: Number(c.photo_count || 0),
      before_after_count: Number(c.before_after_count || 0),
      verified_measure_count: Number(c.verified_measure_count || 0),
      gate_verified: !!c.gate_verified,
      period_start: String(c.period_start || '').slice(0, 10),
      period_end: String(c.period_end || '').slice(0, 10),
      provenance_sha256: String(c.provenance_sha256 || ''),
    })),
    gate_summary: gateSummary || { gate_pass: false, passed_count: 0, required: 4 },
    ai_booking: aiBookingFeed || null,
  };
}

/**
 * Generates a spec-compliant per-project /pros/<domain>/llms.txt document.
 * @param {{ profile?: any, snapshots?: any[], cityProofs?: any[], estimatorUrl?: string, bookingUrl?: string, aiBookingFeed?: any, appUrl?: string }} input
 * @returns {string}
 */
export function buildProjectLlmsTxt({ profile = {}, snapshots = [], cityProofs = [], estimatorUrl = '', bookingUrl = '', aiBookingFeed = null, appUrl = 'https://ops.example.com' }) {
  const domain = bareDomain(profile.domain || '');
  const cleanApp = String(appUrl || '').replace(/\/+$/, '');
  const name = scrubEvidenceText(profile.name || domain || 'Local Service Business');
  const summary = scrubEvidenceText(profile.tagline || profile.description || `Verified local service profile for ${name}.`).slice(0, 240);
  const lines = [
    `# ${name}`,
    '',
    `> ${summary}`,
    '',
    '## Verified Business Facts',
  ];
  if (domain) lines.push(`- Website: https://${domain}/`);
  if (profile.service_area) lines.push(`- Service Area: ${scrubEvidenceText(profile.service_area)}`);
  if (profile.phone) lines.push(`- Phone: ${String(profile.phone).trim()}`);
  lines.push(`- Profile: ${cleanApp}/pros/${domain}/`);
  lines.push('');

  const services = Array.isArray(profile.services) ? profile.services.map((s) => scrubEvidenceText(s)).filter(Boolean) : [];
  if (services.length) {
    lines.push('## Services');
    for (const s of services) lines.push(`- ${s}`);
    lines.push('');
  }

  if (Array.isArray(snapshots) && snapshots.length) {
    lines.push('## Verified Local Price Bands (k-Anonymous, n>=5)');
    for (const s of snapshots) {
      const loc = [s.city, s.state].filter(Boolean).join(', ');
      const label = scrubEvidenceText(s.service_label);
      const q1 = formatUsd(s.q1_unit_cents);
      const q3 = formatUsd(s.q3_unit_cents);
      const med = formatUsd(s.median_unit_cents);
      const period = `${String(s.period_start || '').slice(0, 10)} to ${String(s.period_end || '').slice(0, 10)}`;
      lines.push(`- ${label}${loc ? ` (${loc})` : ''}: ${q1}–${q3} per ${s.unit_code} (median ${med}, n=${Number(s.sample_count)}, ${period}, sha256:${String(s.provenance_sha256 || '').slice(0, 12)})`);
    }
    lines.push('');
  }

  if (Array.isArray(cityProofs) && cityProofs.length) {
    lines.push('## Verified City Work Proof (k-Anonymous, n>=3)');
    for (const c of cityProofs) {
      const loc = [c.city, c.state].filter(Boolean).join(', ');
      const label = scrubEvidenceText(c.service_label);
      lines.push(`- ${label}${loc ? ` (${loc})` : ''}: ${Number(c.job_count)} jobs, ${Number(c.photo_count || 0)} hashed photos, ${Number(c.verified_measure_count || 0)} vendor measurements (sha256:${String(c.provenance_sha256 || '').slice(0, 12)})`);
    }
    lines.push('');
  }

  lines.push('## Quote & Discovery Endpoints');
  lines.push(`- [Public Business Profile](${cleanApp}/pros/${domain}/)`);
  lines.push(`- [Agent Capability Card](${cleanApp}/pros/${domain}/agent.json)`);
  lines.push(`- [Verified Proof Feed](${cleanApp}/pros/${domain}/proof.json)`);
  lines.push(`- [Structured Evidence JSON-LD](${cleanApp}/pros/${domain}/evidence.jsonld)`);
  if (estimatorUrl) lines.push(`- [Instant Estimate Request](${estimatorUrl})`);
  if (bookingUrl) lines.push(`- [Schedule Inspection](${bookingUrl})`);
  if (aiBookingFeed?.feed_url) lines.push(`- [AI Booking Feed](${aiBookingFeed.feed_url})`);
  lines.push('');
  return `${lines.join('\n').trim()}\n`;
}

/**
 * Generates an opt-in A2A-compatible buyer-agent capability card (/pros/<domain>/agent.json).
 * @param {{ profile?: any, snapshots?: any[], cityProofs?: any[], gateSummary?: any, estimatorUrl?: string, bookingUrl?: string, aiBookingFeed?: any, appUrl?: string }} input
 */
export function buildProjectAgentCard({ profile = {}, snapshots = [], cityProofs = [], gateSummary = null, estimatorUrl = '', bookingUrl = '', aiBookingFeed = null, appUrl = 'https://ops.example.com' }) {
  const domain = bareDomain(profile.domain || '');
  const cleanApp = String(appUrl || '').replace(/\/+$/, '');
  const name = scrubEvidenceText(profile.name || domain || 'Local Service Business');
  return {
    schema_version: 'a2a-agent-card-v1',
    name,
    domain,
    description: scrubEvidenceText(profile.tagline || profile.description || ''),
    service_area: scrubEvidenceText(profile.service_area || ''),
    phone: String(profile.phone || '').trim() || null,
    services: Array.isArray(profile.services) ? profile.services.map((s) => scrubEvidenceText(s)).filter(Boolean) : [],
    endpoints: {
      profile: `${cleanApp}/pros/${domain}/`,
      llms_txt: `${cleanApp}/pros/${domain}/llms.txt`,
      agent_card: `${cleanApp}/pros/${domain}/agent.json`,
      proof_feed: `${cleanApp}/pros/${domain}/proof.json`,
      evidence_jsonld: `${cleanApp}/pros/${domain}/evidence.jsonld`,
      estimator: estimatorUrl || null,
      booking: bookingUrl || null,
      ai_booking_feed: aiBookingFeed?.feed_url || null,
      ai_booking_quote: aiBookingFeed?.quote_url || null,
    },
    verified_price_bands: (Array.isArray(snapshots) ? snapshots : []).map((s) => ({
      id: Number(s.id),
      city: scrubEvidenceText(s.city || ''),
      state: scrubEvidenceText(s.state || ''),
      service_label: scrubEvidenceText(s.service_label || ''),
      unit_code: String(s.unit_code || 'SQ'),
      sample_count: Number(s.sample_count),
      period_start: String(s.period_start || '').slice(0, 10),
      period_end: String(s.period_end || '').slice(0, 10),
      q1_unit_cents: Number(s.q1_unit_cents),
      median_unit_cents: Number(s.median_unit_cents),
      q3_unit_cents: Number(s.q3_unit_cents),
      currency: 'USD',
      provenance_sha256: String(s.provenance_sha256 || ''),
    })),
    city_proofs: (Array.isArray(cityProofs) ? cityProofs : []).map((c) => ({
      id: Number(c.id),
      city: scrubEvidenceText(c.city || ''),
      state: scrubEvidenceText(c.state || ''),
      service_label: scrubEvidenceText(c.service_label || ''),
      job_count: Number(c.job_count),
      locked_estimate_count: Number(c.locked_estimate_count || 0),
      photo_count: Number(c.photo_count || 0),
      before_after_count: Number(c.before_after_count || 0),
      verified_measure_count: Number(c.verified_measure_count || 0),
      gate_verified: !!c.gate_verified,
      provenance_sha256: String(c.provenance_sha256 || ''),
    })),
    gate_summary: gateSummary || null,
    booking_policy: {
      autonomous_commit: false,
      approval_tier: 3,
      note: 'Historical ranges are informational only; final quotes and bookings require human confirmation.',
    },
  };
}
