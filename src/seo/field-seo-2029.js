// Field-to-Search & Agentic Bridge engine (2029 Retrospective, migration 949).
// Mines k-anonymous (n >= 5), PII-scrubbed, SHA-256-stamped local cost bands from
// locked field_estimates and k-anonymous (n >= 3) city geo-proof backed by hashed
// field_photos and final vendor field_measures; manages opt-in /pros/:domain/
// {llms.txt,agent.json,proof.json,evidence.jsonld} discovery (plus G-01 AI Booking);
// scores 2029 agentic quote readiness; detects snapshot staleness/drift; pushes
// verified HTML answer blocks to WordPress as drafts; and reconciles Search/AI
// surfaces (including lead_events and cross-period Books revenue) in integer cents.
// Never invents prices, never leaks customer PII, and never publishes without
// owner/admin approval (Tier 3 in src/harness/policy.js). Gated by SEO_FIELD_2029.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail, str, idOf } from '../crm/store.js';
import { hydrateScope } from '../connections.js';
import { getProjectProfile, findPublicProfile, normalizeDomain } from '../profiles.js';
import { TOKEN_RE } from '../field/estimator-embed.js';
import { safeFetch } from '../util/safe-fetch.js';
import { createDraft } from '../integrations/wordpress.js';
import { auditRobotsForAiBots, auditLlmsTxt } from './aiseo-agentic-readiness.js';
import {
  MIN_K_ANONYMITY,
  MIN_CITY_PROOF_JOBS,
  containsPii,
  scrubEvidenceText,
  computeFieldPriceBand,
  scalePriceBandForQuantity,
  computeCityWorkProof,
  detectSnapshotDrift,
  computeSurfaceAttribution,
  scoreAgenticReadiness,
  buildFieldEvidenceJsonLd,
  buildCombinedEvidenceJsonLd,
  buildPublicProofFeed,
  buildVerifiedAnswerBlockHtml,
  buildProjectLlmsTxt,
  buildProjectAgentCard,
} from './field-evidence-math.js';

export const fieldSeo2029Deps = { fetch: safeFetch };

export const ALLOWED_UNITS = Object.freeze(['SQ', 'SF', 'LF', 'EA', 'HR', 'JOB']);
export const SNAPSHOT_STATUSES = Object.freeze(['draft', 'approved', 'archived']);
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REL_BOOK_RE = /^\/(?:b\/[a-f0-9]{32}|book\/[a-zA-Z0-9_-]{8,40}(?:\/[a-z0-9-]{2,60})?)$/;
const REL_AI_BOOK_RE = /^\/api\/ai-booking\/[a-zA-Z0-9_-]{8,40}\/(?:feed|availability|quote)$/;

const parseJson = (v, fallback) => {
  if (v == null || v === '') return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(String(v)); } catch { return fallback; }
};
const big = (v) => {
  if (v == null || v === '') return 0n;
  if (typeof v === 'bigint') return v;
  const s = String(v).split('.')[0];
  return /^-?\d+$/.test(s) ? BigInt(s) : 0n;
};
const dateStr = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
const isOwnerOrAdmin = (s) => ['owner', 'admin'].includes(String(s?.role || ''));
const requireOwnerOrAdmin = (s, msg) => { if (!isOwnerOrAdmin(s)) fail(403, msg); };
const truthy = (v) => v === true || v === 1 || ['1', 'true', 'on', 'yes'].includes(String(v ?? '').trim().toLowerCase());
const monthLastDay = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);

export function shapeSnapshot(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    city: String(row.city || ''),
    state: String(row.state || ''),
    service_label: String(row.service_label || ''),
    unit_code: String(row.unit_code || 'SQ'),
    sample_count: Number(row.sample_count || 0),
    period_start: dateStr(row.period_start),
    period_end: dateStr(row.period_end),
    min_unit_cents: Number(row.min_unit_cents || 0),
    q1_unit_cents: Number(row.q1_unit_cents || 0),
    median_unit_cents: Number(row.median_unit_cents || 0),
    q3_unit_cents: Number(row.q3_unit_cents || 0),
    max_unit_cents: Number(row.max_unit_cents || 0),
    total_quantity_milli: String(row.total_quantity_milli ?? '0'),
    provenance_sha256: String(row.provenance_sha256 || ''),
    jsonld_graph: parseJson(row.jsonld_graph, null),
    status: String(row.status || 'draft'),
    wp_draft_post_id: row.wp_draft_post_id ? String(row.wp_draft_post_id) : null,
    wp_draft_state: String(row.wp_draft_state || 'not_sent'),
    wp_draft_detail: row.wp_draft_detail ? String(row.wp_draft_detail) : null,
    approved_at: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

export function shapeCityProof(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    city: String(row.city || ''),
    state: String(row.state || ''),
    service_label: String(row.service_label || ''),
    job_count: Number(row.job_count || 0),
    locked_estimate_count: Number(row.locked_estimate_count || 0),
    photo_count: Number(row.photo_count || 0),
    before_after_count: Number(row.before_after_count || 0),
    verified_measure_count: Number(row.verified_measure_count || 0),
    gate_verified: Number(row.gate_verified) === 1,
    period_start: dateStr(row.period_start),
    period_end: dateStr(row.period_end),
    provenance_sha256: String(row.provenance_sha256 || ''),
    proof_json: parseJson(row.proof_json, null),
    status: String(row.status || 'draft'),
    approved_at: row.approved_at ? new Date(row.approved_at).toISOString() : null,
    created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
  };
}

export function validateActionUrl(raw, { projectDomain = '', appUrl = config.appUrl, kind = 'URL' } = {}) {
  const val = String(raw ?? '').trim();
  if (!val) return '';
  if (val.length > 500 || /[\r\n\x00-\x1f\s\\]/.test(val)) fail(400, `${kind} contains invalid characters.`);
  if (val.startsWith('/estimate/')) {
    const rest = val.slice('/estimate/'.length).replace(/\/$/, '');
    const embedSuffix = rest.endsWith('/embed');
    const token = embedSuffix ? rest.slice(0, -'/embed'.length) : rest;
    if (!TOKEN_RE.test(token)) fail(400, `${kind} must be /estimate/<43-character token> (optional /embed).`);
    return embedSuffix ? `/estimate/${token}/embed` : `/estimate/${token}`;
  }
  if (REL_BOOK_RE.test(val) || REL_AI_BOOK_RE.test(val)) return val;
  if (!/^https:\/\//i.test(val)) fail(400, `${kind} must be a relative /estimate/, /book/, or /api/ai-booking/ path, or an https:// URL on the project domain.`);
  let parsed;
  try { parsed = new URL(val); } catch { fail(400, `${kind} is not a valid URL.`); }
  if (parsed.username || parsed.password) fail(400, `${kind} must not contain credentials.`);
  const host = normalizeDomain(parsed.hostname);
  const allowed = new Set();
  if (projectDomain) allowed.add(normalizeDomain(projectDomain));
  try { if (appUrl) allowed.add(normalizeDomain(new URL(appUrl).hostname)); } catch { /* ignore invalid appUrl */ }
  if (!host || !allowed.has(host)) {
    fail(400, `${kind} host (${host || 'unknown'}) is not allowed. Use your project domain or RankHub host.`);
  }
  return parsed.toString();
}

function absoluteIntakeUrl(raw, appUrl = config.appUrl) {
  const val = String(raw || '').trim();
  if (!val) return '';
  if (val.startsWith('/')) return `${String(appUrl || '').replace(/\/+$/, '')}${val}`;
  return val;
}

function estimateTotalCents(totalsJson) {
  const t = parseJson(totalsJson, {});
  const candidate = t?.rcv_cents ?? t?.total_cents ?? t?.acv_net_claim_cents ?? 0;
  return big(candidate);
}

function extractQuantityMilli(row, unitCode, areasByEst, itemsByEst) {
  if (unitCode === 'JOB') return 1000n;
  if (unitCode === 'SQ') {
    const jobSq = Number(row.squares);
    if (Number.isFinite(jobSq) && jobSq > 0) return BigInt(Math.round(jobSq * 1000));
    const areas = areasByEst.get(Number(row.id)) || [];
    let areaSq = 0;
    for (const a of areas) {
      const qObj = parseJson(a.quantities, {});
      const val = Number(qObj?.Squares ?? qObj?.squares ?? 0);
      if (Number.isFinite(val) && val > 0) areaSq += val;
    }
    if (areaSq > 0) return BigInt(Math.round(areaSq * 1000));
  }
  const items = itemsByEst.get(Number(row.id)) || [];
  let sum = 0;
  for (const it of items) {
    const d = parseJson(it.data, {});
    const t = parseJson(it.totals, {});
    const itemUnit = String(d?.unit || '').trim().toUpperCase();
    if (itemUnit !== unitCode) continue;
    const qty = Number(t?.quantity ?? d?.quantity ?? 0);
    if (Number.isFinite(qty) && qty > 0) sum += qty;
  }
  if (sum <= 0 && unitCode === 'SF') {
    const areas = areasByEst.get(Number(row.id)) || [];
    for (const a of areas) {
      const qObj = parseJson(a.quantities, {});
      const val = Number(qObj?.Floor ?? qObj?.RoofFloor ?? qObj?.Walls ?? 0);
      if (Number.isFinite(val) && val > 0) sum += val;
    }
  }
  return sum > 0 ? BigInt(Math.round(sum * 1000)) : 0n;
}

async function loadEstimateSamples(scope, { city = '', state = '', unitCode = 'SQ', workType = '', dateFrom = null, dateTo = null } = {}) {
  const where = [
    'e.workspace_id = ?',
    'e.project_id = ?',
    "e.status = 'locked'",
    'e.deleted_at IS NULL',
    'j.archived_at IS NULL',
    'j.deleted_at IS NULL',
  ];
  const params = [scope.workspaceId, scope.projectId];
  if (city) { where.push('LOWER(TRIM(j.city)) = LOWER(TRIM(?))'); params.push(city); }
  if (state) { where.push('LOWER(TRIM(j.state)) = LOWER(TRIM(?))'); params.push(state); }
  if (workType) { where.push('(LOWER(TRIM(j.work_type)) = LOWER(TRIM(?)) OR LOWER(TRIM(j.type)) = LOWER(TRIM(?)))'); params.push(workType, workType); }
  if (dateFrom) { where.push('DATE(COALESCE(e.locked_at, e.updated_at)) >= ?'); params.push(dateFrom); }
  if (dateTo) { where.push('DATE(COALESCE(e.locked_at, e.updated_at)) <= ?'); params.push(dateTo); }

  const rows = await q(
    `SELECT e.id, e.totals, e.locked_at, e.updated_at, j.squares
       FROM field_estimates e
       JOIN field_jobs j ON j.id = e.job_id AND j.workspace_id = e.workspace_id AND j.project_id = e.project_id
      WHERE ${where.join(' AND ')}
      ORDER BY e.id ASC LIMIT 500`,
    params,
  );
  const areasByEst = new Map();
  const itemsByEst = new Map();
  if (rows.length) {
    const ids = rows.map((r) => Number(r.id));
    const ph = ids.map(() => '?').join(',');
    const [areas, items] = await Promise.all([
      q(`SELECT estimate_id, quantities FROM field_estimate_areas WHERE workspace_id = ? AND project_id = ? AND estimate_id IN (${ph})`, [scope.workspaceId, scope.projectId, ...ids]),
      q(`SELECT estimate_id, data, totals FROM field_estimate_items WHERE workspace_id = ? AND project_id = ? AND estimate_id IN (${ph})`, [scope.workspaceId, scope.projectId, ...ids]),
    ]);
    for (const a of areas) {
      const k = Number(a.estimate_id);
      if (!areasByEst.has(k)) areasByEst.set(k, []);
      areasByEst.get(k).push(a);
    }
    for (const it of items) {
      const k = Number(it.estimate_id);
      if (!itemsByEst.has(k)) itemsByEst.set(k, []);
      itemsByEst.get(k).push(it);
    }
  }
  return rows.map((r) => ({
    estimateId: Number(r.id),
    totalCents: estimateTotalCents(r.totals),
    quantityMilli: extractQuantityMilli(r, unitCode, areasByEst, itemsByEst),
    periodDay: dateStr(r.locked_at || r.updated_at),
  }));
}

async function getGateSummary(workspaceId) {
  try {
    const row = await one(
      'SELECT passed_count, benchmark_count, gate_pass, created_at FROM field_estimator_gate_runs WHERE workspace_id = ? AND dry_run = 0 ORDER BY gate_pass DESC, id DESC LIMIT 1',
      [workspaceId],
    );
    if (!row) return { gate_pass: false, passed_count: 0, required: 4, checked_at: null };
    return {
      gate_pass: Number(row.gate_pass) === 1,
      passed_count: Number(row.passed_count || 0),
      required: 4,
      checked_at: row.created_at ? new Date(row.created_at).toISOString() : null,
    };
  } catch {
    return { gate_pass: false, passed_count: 0, required: 4, checked_at: null };
  }
}

async function resolveAiBookingFeed(workspaceId, projectId, settings, appUrl = config.appUrl) {
  const aiBookingOn = Boolean(config.aiBooking || process.env.AI_BOOKING === '1');
  if (!aiBookingOn || !settings?.expose_ai_booking) return null;
  try {
    const keyRow = await one('SELECT public_key FROM crm_booking_keys WHERE workspace_id = ? LIMIT 1', [workspaceId]);
    if (!keyRow?.public_key) return null;
    const calRow = await one(
      "SELECT slug FROM crm_calendars WHERE workspace_id = ? AND project_id = ? AND active = 1 AND deleted_at IS NULL AND slug IS NOT NULL AND slug <> '' ORDER BY id LIMIT 1",
      [workspaceId, projectId],
    );
    if (!calRow?.slug) return null;
    const base = `${String(appUrl || '').replace(/\/+$/, '')}/api/ai-booking/${encodeURIComponent(keyRow.public_key)}`;
    return {
      feed_url: `${base}/feed`,
      availability_url_template: `${base}/availability?calendar=${encodeURIComponent(calRow.slug)}`,
      quote_url: `${base}/quote`,
      default_calendar: String(calRow.slug),
    };
  } catch {
    return null;
  }
}

export async function mineFieldEstimateEvidence(scope, input = {}, { projectDomain = '', projectName = '', appUrl = config.appUrl } = {}) {
  const city = scrubEvidenceText(str(input.city || '', { max: 100, label: 'City' }));
  const state = scrubEvidenceText(str(input.state || '', { max: 100, label: 'State' }));
  const serviceLabel = scrubEvidenceText(str(input.service_label || '', { min: 1, max: 120, label: 'Service label' }));
  const unitCode = String(input.unit_code || 'SQ').trim().toUpperCase();
  if (!ALLOWED_UNITS.includes(unitCode)) fail(400, `Unit must be one of: ${ALLOWED_UNITS.join(', ')}.`);
  const workType = str(input.work_type || '', { max: 80, label: 'Work type' });
  const dateFrom = input.date_from && DATE_RE.test(String(input.date_from)) ? String(input.date_from) : null;
  const dateTo = input.date_to && DATE_RE.test(String(input.date_to)) ? String(input.date_to) : null;

  const samples = await loadEstimateSamples(scope, { city, state, unitCode, workType, dateFrom, dateTo });
  const computed = computeFieldPriceBand(samples, { unitCode, city, state, serviceLabel });
  if (computed.status !== 'ok' || !computed.band) {
    return {
      ok: false,
      state: 'needs',
      count: computed.count,
      required: MIN_K_ANONYMITY,
      message: `Need at least ${MIN_K_ANONYMITY} locked estimates with positive totals and ${unitCode} quantities (found ${computed.count}). No snapshot was saved.`,
    };
  }

  const [profileRow, projRow] = await Promise.all([
    getProjectProfile(scope.workspaceId, scope.projectId),
    one('SELECT name, domain, location_name FROM projects WHERE id = ? AND workspace_id = ?', [scope.projectId, scope.workspaceId]),
  ]);
  const profile = profileRow || {};
  const profileForLd = {
    name: projectName || projRow?.name || projectDomain || projRow?.domain || 'Local Service Provider',
    domain: projectDomain || projRow?.domain || '',
    service_area: profile.service_area || [city, state].filter(Boolean).join(', ') || projRow?.location_name || '',
    phone: profile.phone || '',
  };
  const draftSnap = {
    city: computed.city,
    state: computed.state,
    service_label: computed.serviceLabel,
    unit_code: computed.unitCode,
    sample_count: computed.count,
    period_start: computed.periodStart,
    period_end: computed.periodEnd,
    q1_unit_cents: computed.band.q1UnitCents,
    median_unit_cents: computed.band.medianUnitCents,
    q3_unit_cents: computed.band.q3UnitCents,
    provenance_sha256: computed.provenanceHash,
  };
  const jsonldGraph = buildFieldEvidenceJsonLd({ profile: profileForLd, snapshot: draftSnap, appUrl });
  const checkStr = JSON.stringify(jsonldGraph).replace(String(profile.phone || '__no_phone__'), '');
  if (containsPii(checkStr)) fail(422, 'Evidence output triggered the PII firewall and was not saved.');

  const inserted = await q(
    `INSERT INTO seo_field_evidence_snapshots
      (workspace_id, project_id, city, state, service_label, unit_code, sample_count,
       period_start, period_end, min_unit_cents, q1_unit_cents, median_unit_cents,
       q3_unit_cents, max_unit_cents, total_quantity_milli, provenance_sha256,
       jsonld_graph, status, wp_draft_state, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft','not_sent',?)`,
    [
      scope.workspaceId, scope.projectId, computed.city, computed.state, computed.serviceLabel,
      computed.unitCode, computed.count, computed.periodStart, computed.periodEnd,
      computed.band.minUnitCents.toString(), computed.band.q1UnitCents.toString(),
      computed.band.medianUnitCents.toString(), computed.band.q3UnitCents.toString(),
      computed.band.maxUnitCents.toString(), computed.band.totalQuantityMilli.toString(),
      computed.provenanceHash, JSON.stringify(jsonldGraph), scope.userId ?? null,
    ],
  );
  const saved = await one(
    'SELECT * FROM seo_field_evidence_snapshots WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [inserted.insertId, scope.workspaceId, scope.projectId],
  );
  return { ok: true, state: 'ok', snapshot: shapeSnapshot(saved) };
}

export async function mineCityWorkProof(scope, input = {}) {
  const city = scrubEvidenceText(str(input.city || '', { min: 1, max: 100, label: 'City' }));
  const state = scrubEvidenceText(str(input.state || '', { max: 100, label: 'State' }));
  const serviceLabel = scrubEvidenceText(str(input.service_label || '', { min: 1, max: 120, label: 'Service label' }));

  const where = [
    'workspace_id = ?',
    'project_id = ?',
    'archived_at IS NULL',
    'deleted_at IS NULL',
    'LOWER(TRIM(city)) = LOWER(TRIM(?))',
  ];
  const params = [scope.workspaceId, scope.projectId, city];
  if (state) { where.push('LOWER(TRIM(state)) = LOWER(TRIM(?))'); params.push(state); }

  const jobs = await q(
    `SELECT id, created_at, updated_at FROM field_jobs WHERE ${where.join(' AND ')} ORDER BY id ASC LIMIT 500`,
    params,
  );
  if (jobs.length < MIN_CITY_PROOF_JOBS) {
    return {
      ok: false,
      state: 'needs',
      count: jobs.length,
      required: MIN_CITY_PROOF_JOBS,
      message: `Need at least ${MIN_CITY_PROOF_JOBS} active jobs in ${city} to build a city proof pack (found ${jobs.length}). No proof pack was saved.`,
    };
  }

  const jobIds = jobs.map((j) => Number(j.id));
  const ph = jobIds.map(() => '?').join(',');
  const [estRows, photoRows, measureRows, gateSummary] = await Promise.all([
    q(`SELECT id, job_id FROM field_estimates WHERE workspace_id = ? AND project_id = ? AND status = 'locked' AND deleted_at IS NULL AND job_id IN (${ph}) ORDER BY id ASC`, [scope.workspaceId, scope.projectId, ...jobIds]),
    q(`SELECT job_id, sha256, stage FROM field_photos WHERE workspace_id = ? AND project_id = ? AND upload_status IN ('stored','mirrored') AND deleted_at IS NULL AND archived_at IS NULL AND job_id IN (${ph})`, [scope.workspaceId, scope.projectId, ...jobIds]),
    q(`SELECT job_id, COUNT(*) AS cnt FROM field_measures WHERE workspace_id = ? AND project_id = ? AND source IN ('import_gaf','import_eagleview','import_hover') AND status = 'final' AND job_id IN (${ph}) GROUP BY job_id`, [scope.workspaceId, scope.projectId, ...jobIds]),
    getGateSummary(scope.workspaceId),
  ]);

  const estByJob = new Map();
  for (const e of estRows) estByJob.set(Number(e.job_id), Number(e.id));
  const photosByJob = new Map();
  for (const p of photoRows) {
    const k = Number(p.job_id);
    if (!photosByJob.has(k)) photosByJob.set(k, { hashes: [], stages: [] });
    if (p.sha256) photosByJob.get(k).hashes.push(String(p.sha256));
    if (p.stage) photosByJob.get(k).stages.push(String(p.stage));
  }
  const measureByJob = new Map();
  for (const m of measureRows) measureByJob.set(Number(m.job_id), Number(m.cnt || 0));

  const proofInputs = jobs.map((j) => {
    const jid = Number(j.id);
    const pd = photosByJob.get(jid) || { hashes: [], stages: [] };
    return {
      jobId: jid,
      periodDay: dateStr(j.created_at || j.updated_at),
      lockedEstimateId: estByJob.get(jid) ?? null,
      photoHashes: pd.hashes,
      stages: pd.stages,
      verifiedMeasureCount: measureByJob.get(jid) || 0,
    };
  });

  const computed = computeCityWorkProof(proofInputs, { city, state, serviceLabel, gateVerified: gateSummary.gate_pass });
  if (containsPii(JSON.stringify({ city: computed.city, state: computed.state, serviceLabel: computed.serviceLabel }))) {
    fail(422, 'City proof output triggered the PII firewall and was not saved.');
  }
  const proofJson = {
    city: computed.city,
    state: computed.state,
    service_label: computed.serviceLabel,
    stage_breakdown: computed.stageBreakdown,
    gate_summary: gateSummary,
  };
  const ins = await q(
    `INSERT INTO seo_field_city_proofs
      (workspace_id, project_id, city, state, service_label, job_count, locked_estimate_count,
       photo_count, before_after_count, verified_measure_count, gate_verified,
       period_start, period_end, provenance_sha256, proof_json, status, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?)`,
    [
      scope.workspaceId, scope.projectId, computed.city, computed.state, computed.serviceLabel,
      computed.jobCount, computed.lockedEstimateCount, computed.photoCount,
      computed.beforeAfterCount, computed.verifiedMeasureCount, computed.gateVerified ? 1 : 0,
      computed.periodStart, computed.periodEnd, computed.provenanceHash,
      JSON.stringify(proofJson), scope.userId ?? null,
    ],
  );
  const row = await one('SELECT * FROM seo_field_city_proofs WHERE id = ? AND workspace_id = ? AND project_id = ?', [ins.insertId, scope.workspaceId, scope.projectId]);
  return { ok: true, state: 'ok', proof: shapeCityProof(row) };
}

export async function listCityProofs(scope, { status = '' } = {}) {
  try {
    if (status && SNAPSHOT_STATUSES.includes(status)) {
      const rows = await q('SELECT * FROM seo_field_city_proofs WHERE workspace_id = ? AND project_id = ? AND status = ? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId, status]);
      return rows.map(shapeCityProof);
    }
    const rows = await q('SELECT * FROM seo_field_city_proofs WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
    return rows.map(shapeCityProof);
  } catch {
    return [];
  }
}

export async function approveCityProof(scope, input = {}) {
  requireOwnerOrAdmin(scope, 'Only an owner or admin can approve city proof packs for public discovery.');
  const id = idOf(input.proof_id ?? input.id, 'City proof');
  const existing = await one('SELECT id FROM seo_field_city_proofs WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, scope.workspaceId, scope.projectId]);
  if (!existing) fail(404, 'City proof pack not found.');
  await q("UPDATE seo_field_city_proofs SET status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND workspace_id = ? AND project_id = ?", [scope.userId ?? null, id, scope.workspaceId, scope.projectId]);
  return shapeCityProof(await one('SELECT * FROM seo_field_city_proofs WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, scope.workspaceId, scope.projectId]));
}

export async function archiveCityProof(scope, input = {}) {
  const id = idOf(input.proof_id ?? input.id, 'City proof');
  const existing = await one('SELECT id FROM seo_field_city_proofs WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, scope.workspaceId, scope.projectId]);
  if (!existing) fail(404, 'City proof pack not found.');
  await q("UPDATE seo_field_city_proofs SET status = 'archived' WHERE id = ? AND workspace_id = ? AND project_id = ?", [id, scope.workspaceId, scope.projectId]);
  return shapeCityProof(await one('SELECT * FROM seo_field_city_proofs WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, scope.workspaceId, scope.projectId]));
}

export async function listEvidenceSnapshots(scope, { status = '' } = {}) {
  if (status && SNAPSHOT_STATUSES.includes(status)) {
    const rows = await q(
      'SELECT * FROM seo_field_evidence_snapshots WHERE workspace_id = ? AND project_id = ? AND status = ? ORDER BY id DESC LIMIT 100',
      [scope.workspaceId, scope.projectId, status],
    );
    return rows.map(shapeSnapshot);
  }
  const rows = await q(
    'SELECT * FROM seo_field_evidence_snapshots WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 100',
    [scope.workspaceId, scope.projectId],
  );
  return rows.map(shapeSnapshot);
}

export async function approveEvidenceSnapshot(scope, input = {}) {
  requireOwnerOrAdmin(scope, 'Only an owner or admin can approve evidence snapshots for public discovery.');
  const id = idOf(input.snapshot_id ?? input.id, 'Snapshot');
  const existing = await one(
    'SELECT id, status FROM seo_field_evidence_snapshots WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [id, scope.workspaceId, scope.projectId],
  );
  if (!existing) fail(404, 'Evidence snapshot not found.');
  await q(
    "UPDATE seo_field_evidence_snapshots SET status = 'approved', approved_by = ?, approved_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND workspace_id = ? AND project_id = ?",
    [scope.userId ?? null, id, scope.workspaceId, scope.projectId],
  );
  const row = await one(
    'SELECT * FROM seo_field_evidence_snapshots WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [id, scope.workspaceId, scope.projectId],
  );
  return shapeSnapshot(row);
}

export async function archiveEvidenceSnapshot(scope, input = {}) {
  const id = idOf(input.snapshot_id ?? input.id, 'Snapshot');
  const existing = await one(
    'SELECT id FROM seo_field_evidence_snapshots WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [id, scope.workspaceId, scope.projectId],
  );
  if (!existing) fail(404, 'Evidence snapshot not found.');
  await q(
    "UPDATE seo_field_evidence_snapshots SET status = 'archived' WHERE id = ? AND workspace_id = ? AND project_id = ?",
    [id, scope.workspaceId, scope.projectId],
  );
  const row = await one(
    'SELECT * FROM seo_field_evidence_snapshots WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [id, scope.workspaceId, scope.projectId],
  );
  return shapeSnapshot(row);
}

export async function calculateScaledBand(scope, { snapshot_id, quantity } = {}) {
  const id = idOf(snapshot_id, 'Snapshot');
  const row = await one('SELECT * FROM seo_field_evidence_snapshots WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Evidence snapshot not found.');
  const qtyNum = Number(String(quantity ?? '').trim());
  if (!Number.isFinite(qtyNum) || qtyNum <= 0 || qtyNum > 100000) fail(400, 'Quantity must be a positive number up to 100,000.');
  const qtyMilli = BigInt(Math.round(qtyNum * 1000));
  const scaled = scalePriceBandForQuantity(shapeSnapshot(row), qtyMilli);
  if (!scaled) fail(400, 'Snapshot has no valid unit prices to scale.');
  return {
    snapshot_id: id,
    service_label: String(row.service_label || ''),
    unit_code: scaled.unitCode,
    quantity: qtyNum,
    quantity_milli: scaled.quantityMilli.toString(),
    low_cents: scaled.lowCents.toString(),
    median_cents: scaled.medianCents.toString(),
    high_cents: scaled.highCents.toString(),
  };
}

export async function evaluateSnapshotsDrift(scope, snapshots = []) {
  const out = {};
  const list = Array.isArray(snapshots) ? snapshots.slice(0, 12) : [];
  const cache = new Map();
  for (const s of list) {
    const key = `${s.city}|${s.state}|${s.unit_code}`.toLowerCase();
    let liveBand = cache.get(key);
    if (liveBand === undefined) {
      const samples = await loadEstimateSamples(scope, { city: s.city, state: s.state, unitCode: s.unit_code });
      liveBand = computeFieldPriceBand(samples, { city: s.city, state: s.state, unitCode: s.unit_code, serviceLabel: s.service_label });
      cache.set(key, liveBand);
    }
    out[s.id] = detectSnapshotDrift({ snapshot: s, liveBand });
  }
  return out;
}

export async function pushEvidenceDraftToWordPress(scope, input = {}, { appUrl = config.appUrl } = {}) {
  requireOwnerOrAdmin(scope, 'Only an owner or admin can send verified evidence drafts to WordPress.');
  const id = idOf(input.snapshot_id ?? input.id, 'Snapshot');
  const snapRow = await one('SELECT * FROM seo_field_evidence_snapshots WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, scope.workspaceId, scope.projectId]);
  if (!snapRow) fail(404, 'Evidence snapshot not found.');
  if (snapRow.wp_draft_state === 'applied_verified') fail(409, `Already delivered as WordPress draft #${snapRow.wp_draft_post_id}.`);
  if (snapRow.wp_draft_state === 'uncertain' || snapRow.wp_draft_state === 'sending') {
    fail(409, 'Check WordPress before sending again — the prior attempt is unconfirmed.');
  }

  let connection = null;
  try {
    const hydrated = await hydrateScope({ workspaceId: scope.workspaceId, projectId: scope.projectId });
    connection = hydrated?.connections?.wordpress || null;
  } catch {
    connection = null;
  }
  if (!connection) {
    return { ok: false, state: 'needs', message: 'Connect WordPress for this project (Settings → Connections) to send verified answer-block drafts.' };
  }

  const claim = await q(
    "UPDATE seo_field_evidence_snapshots SET wp_draft_state = 'sending' WHERE id = ? AND workspace_id = ? AND project_id = ? AND wp_draft_state IN ('not_sent','failed')",
    [id, scope.workspaceId, scope.projectId],
  );
  if (!claim.affectedRows) fail(409, 'That snapshot draft is already being sent — reload the page.');

  const [profile, settings, projRow, cityProofRow] = await Promise.all([
    getProjectProfile(scope.workspaceId, scope.projectId),
    getAgenticSettings(scope),
    one('SELECT name, domain, location_name FROM projects WHERE id = ? AND workspace_id = ?', [scope.projectId, scope.workspaceId]),
    one("SELECT * FROM seo_field_city_proofs WHERE workspace_id = ? AND project_id = ? AND status = 'approved' AND LOWER(TRIM(city)) = LOWER(TRIM(?)) ORDER BY id DESC LIMIT 1", [scope.workspaceId, scope.projectId, String(snapRow.city || '')]),
  ]);
  const snapshot = shapeSnapshot(snapRow);
  const mergedProfile = {
    name: projRow?.name || projRow?.domain || 'Local Service Provider',
    domain: projRow?.domain || '',
    service_area: profile?.service_area || projRow?.location_name || '',
    phone: profile?.phone || '',
  };
  const html = buildVerifiedAnswerBlockHtml({
    profile: mergedProfile,
    snapshot,
    cityProof: cityProofRow ? shapeCityProof(cityProofRow) : null,
    estimatorUrl: absoluteIntakeUrl(settings.public_estimator_url, appUrl),
    bookingUrl: absoluteIntakeUrl(settings.booking_url, appUrl),
    appUrl,
  });
  const title = `${snapshot.service_label}${snapshot.city ? ` — ${snapshot.city} Verified Cost Band` : ' — Verified Cost Band'}`.slice(0, 200);
  try {
    const post = await createDraft(connection, { title, content: html }, fieldSeo2029Deps.fetch);
    const detail = `Delivered as WordPress draft #${post.id} and verified by read-back (never published automatically).`;
    await q(
      "UPDATE seo_field_evidence_snapshots SET wp_draft_post_id = ?, wp_draft_state = 'applied_verified', wp_draft_detail = ? WHERE id = ? AND workspace_id = ? AND project_id = ?",
      [String(post.id), detail.slice(0, 500), id, scope.workspaceId, scope.projectId],
    );
    return { ok: true, state: 'ok', post_id: String(post.id), message: detail };
  } catch (e) {
    const nextState = e?.definitive ? 'failed' : 'uncertain';
    const detail = String(e?.message || e).slice(0, 500);
    await q(
      'UPDATE seo_field_evidence_snapshots SET wp_draft_state = ?, wp_draft_detail = ? WHERE id = ? AND workspace_id = ? AND project_id = ?',
      [nextState, detail, id, scope.workspaceId, scope.projectId],
    );
    return { ok: false, state: nextState, message: detail };
  }
}

export async function getAgenticSettings(scope) {
  const row = await one(
    'SELECT * FROM seo_agentic_settings WHERE workspace_id = ? AND project_id = ?',
    [scope.workspaceId, scope.projectId],
  );
  if (!row) {
    return {
      agent_discovery_enabled: false,
      expose_ai_booking: false,
      public_estimator_url: '',
      booking_url: '',
      robots_txt_snapshot: '',
      updated_at: null,
    };
  }
  return {
    agent_discovery_enabled: Number(row.agent_discovery_enabled) === 1,
    expose_ai_booking: Number(row.expose_ai_booking) === 1,
    public_estimator_url: String(row.public_estimator_url || ''),
    booking_url: String(row.booking_url || ''),
    robots_txt_snapshot: String(row.robots_txt_snapshot || ''),
    updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

export async function saveAgenticSettings(scope, input = {}, { projectDomain = '', appUrl = config.appUrl } = {}) {
  requireOwnerOrAdmin(scope, 'Only an owner or admin can change public agent discovery settings.');
  const enabled = truthy(input.agent_discovery_enabled) ? 1 : 0;
  const exposeAiBooking = truthy(input.expose_ai_booking) ? 1 : 0;
  const estimatorUrl = validateActionUrl(input.public_estimator_url, { projectDomain, appUrl, kind: 'Estimator URL' });
  const bookingUrl = validateActionUrl(input.booking_url, { projectDomain, appUrl, kind: 'Booking URL' });
  const robots = String(input.robots_txt_snapshot ?? '').slice(0, 16000);

  await q(
    `INSERT INTO seo_agentic_settings
      (workspace_id, project_id, agent_discovery_enabled, expose_ai_booking, public_estimator_url, booking_url, robots_txt_snapshot, updated_by)
     VALUES (?,?,?,?,?,?,?,?)
     ON DUPLICATE KEY UPDATE
       agent_discovery_enabled = VALUES(agent_discovery_enabled),
       expose_ai_booking = VALUES(expose_ai_booking),
       public_estimator_url = VALUES(public_estimator_url),
       booking_url = VALUES(booking_url),
       robots_txt_snapshot = VALUES(robots_txt_snapshot),
       updated_by = VALUES(updated_by)`,
    [scope.workspaceId, scope.projectId, enabled, exposeAiBooking, estimatorUrl, bookingUrl, robots, scope.userId ?? null],
  );
  return getAgenticSettings(scope);
}

function signedProposalTotal(row) {
  const opts = parseJson(row.options, []);
  const chosenKey = row.chosen_option ? String(row.chosen_option) : '';
  if (Array.isArray(opts) && chosenKey) {
    const match = opts.find((o) => o && String(o.key) === chosenKey);
    if (match && match.total_cents != null) return big(match.total_cents);
  }
  return big(row.doc_total_cents ?? 0);
}

export async function attributionReport2029(scope, { from = '', to = '', basis = 'accrual' } = {}) {
  const now = new Date();
  const ymNow = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const startMonth = MONTH_RE.test(String(from || '')) ? String(from) : ymNow;
  const endMonth = MONTH_RE.test(String(to || '')) ? String(to) : ymNow;
  if (startMonth > endMonth) fail(400, 'Start month must be on or before end month.');
  const acctBasis = basis === 'cash' ? 'cash' : 'accrual';
  const startDate = `${startMonth}-01`;
  const endDate = monthLastDay(endMonth);

  const [jobRows, estRows, propRows, revRows, spendRows] = await Promise.all([
    q(
      `SELECT id, lead_source, status, price_cents, created_at
         FROM field_jobs
        WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL AND deleted_at IS NULL
          AND DATE(created_at) BETWEEN ? AND ?`,
      [scope.workspaceId, scope.projectId, startDate, endDate],
    ),
    q(
      `SELECT e.job_id, e.id, e.totals
         FROM field_estimates e
        WHERE e.workspace_id = ? AND e.project_id = ? AND e.status = 'locked' AND e.deleted_at IS NULL
        ORDER BY e.id ASC`,
      [scope.workspaceId, scope.projectId],
    ),
    q(
      `SELECT p.job_id, p.options, p.chosen_option, p.status, d.total_cents AS doc_total_cents
         FROM field_proposals p
         LEFT JOIN crm_documents d ON d.id = p.document_id AND d.workspace_id = p.workspace_id AND d.project_id = p.project_id
        WHERE p.workspace_id = ? AND p.project_id = ? AND p.status = 'signed'`,
      [scope.workspaceId, scope.projectId],
    ),
    q(
      `SELECT l.job_id, COALESCE(SUM(l.credit_cents - l.debit_cents), 0) AS revenue_cents
         FROM books_journal_lines l
         JOIN books_journal e ON e.id = l.journal_id AND e.workspace_id = l.workspace_id AND e.project_id = l.project_id
         JOIN books_accounts a ON a.id = l.account_id AND a.workspace_id = l.workspace_id AND a.project_id = l.project_id AND a.type = 'income'
        WHERE l.workspace_id = ? AND l.project_id = ? AND l.basis IN (?, 'both')
          AND e.entry_date BETWEEN ? AND ? AND l.job_id IS NOT NULL
        GROUP BY l.job_id`,
      [scope.workspaceId, scope.projectId, acctBasis, startDate, endDate],
    ),
    q(
      `SELECT channel, spend_cents FROM books_marketing_spend
        WHERE workspace_id = ? AND project_id = ? AND month BETWEEN ? AND ?`,
      [scope.workspaceId, scope.projectId, startMonth, endMonth],
    ),
  ]);

  // Include prior-period jobs whose Books income posted in this window (without counting them as new leads).
  const inWindowIds = new Set(jobRows.map((j) => Number(j.id)));
  const extraRevJobIds = revRows.map((r) => Number(r.job_id)).filter((id) => id > 0 && !inWindowIds.has(id));
  let priorJobs = [];
  if (extraRevJobIds.length) {
    const ph = extraRevJobIds.map(() => '?').join(',');
    priorJobs = await q(
      `SELECT id, lead_source, status, price_cents, created_at
         FROM field_jobs
        WHERE workspace_id = ? AND project_id = ? AND deleted_at IS NULL AND id IN (${ph})`,
      [scope.workspaceId, scope.projectId, ...extraRevJobIds],
    );
  }
  const allJobs = [
    ...jobRows.map((j) => ({ ...j, countLead: true })),
    ...priorJobs.map((j) => ({ ...j, countLead: false })),
  ];

  // Fallback to lead_events.source when field_jobs.lead_source is blank.
  const blankIds = allJobs.filter((j) => !String(j.lead_source || '').trim()).map((j) => Number(j.id));
  const leadSourceFallback = new Map();
  if (blankIds.length) {
    try {
      const ph = blankIds.map(() => '?').join(',');
      const leRows = await q(
        `SELECT job_id, source FROM lead_events WHERE workspace_id = ? AND project_id = ? AND job_id IN (${ph}) ORDER BY id ASC`,
        [scope.workspaceId, scope.projectId, ...blankIds],
      );
      for (const lr of leRows) {
        if (lr.source) leadSourceFallback.set(Number(lr.job_id), String(lr.source));
      }
    } catch { /* lead_events absent on older installs */ }
  }

  const latestEstByJob = new Map();
  for (const e of estRows) latestEstByJob.set(Number(e.job_id), estimateTotalCents(e.totals));
  const signedByJob = new Map();
  for (const p of propRows) {
    const k = Number(p.job_id);
    signedByJob.set(k, (signedByJob.get(k) || 0n) + signedProposalTotal(p));
  }
  const revByJob = new Map();
  for (const r of revRows) revByJob.set(Number(r.job_id), big(r.revenue_cents));

  const wonStatuses = new Set(['Sold', 'Completed', 'Won', 'In Progress', 'Scheduled', 'Invoiced', 'Paid']);
  const jobs = allJobs.map((j) => {
    const jid = Number(j.id);
    const signed = signedByJob.get(jid) || 0n;
    const rev = revByJob.get(jid) || 0n;
    const isWon = signed > 0n || rev > 0n || wonStatuses.has(String(j.status || ''));
    const rawSource = String(j.lead_source || '').trim() || leadSourceFallback.get(jid) || '';
    return {
      id: jid,
      leadSource: rawSource,
      estimatedRcvCents: j.countLead ? (latestEstByJob.get(jid) || 0n) : 0n,
      signedProposalCents: j.countLead ? signed : 0n,
      postedRevenueCents: rev,
      isWon,
      countLead: j.countLead,
    };
  });
  const spend = spendRows.map((s) => ({ channel: String(s.channel || ''), spendCents: big(s.spend_cents) }));
  const agg = computeSurfaceAttribution({ jobs, spend });

  return {
    from: startMonth,
    to: endMonth,
    basis: acctBasis,
    surfaces: agg.surfaces.map((r) => ({
      surface: r.surface,
      label: r.label,
      leads: r.leads,
      won: r.won,
      estimated_rcv_cents: r.estimatedRcvCents.toString(),
      signed_proposal_cents: r.signedProposalCents.toString(),
      posted_revenue_cents: r.postedRevenueCents.toString(),
      spend_cents: r.spendCents.toString(),
      close_rate_bp: r.closeRateBp,
      realization_bp: r.realizationBp,
      cost_per_lead_cents: r.costPerLeadCents == null ? null : r.costPerLeadCents.toString(),
      net_roi_bp: r.netRoiBp,
    })),
    totals: {
      leads: agg.totals.leads,
      won: agg.totals.won,
      estimated_rcv_cents: agg.totals.estimatedRcvCents.toString(),
      signed_proposal_cents: agg.totals.signedProposalCents.toString(),
      posted_revenue_cents: agg.totals.postedRevenueCents.toString(),
      spend_cents: agg.totals.spendCents.toString(),
      close_rate_bp: agg.totals.closeRateBp,
      net_roi_bp: agg.totals.netRoiBp,
    },
  };
}

export async function agenticReadinessAudit(scope, { project = {}, appUrl = config.appUrl } = {}) {
  const [profile, settings, approvedSnapshots, approvedCityProofs, gateSummary] = await Promise.all([
    getProjectProfile(scope.workspaceId, scope.projectId),
    getAgenticSettings(scope),
    listEvidenceSnapshots(scope, { status: 'approved' }),
    listCityProofs(scope, { status: 'approved' }),
    getGateSummary(scope.workspaceId),
  ]);
  const aiBookingFeed = await resolveAiBookingFeed(scope.workspaceId, scope.projectId, settings, appUrl);

  const mergedProfile = {
    name: project.name || '',
    domain: project.domain || '',
    tagline: profile?.tagline || '',
    description: profile?.description || '',
    services: profile?.services || [],
    service_area: profile?.service_area || project.location_name || '',
    phone: profile?.phone || '',
  };
  const profilePublic = !!profile?.public_enabled;
  const profileComplete = !!(mergedProfile.tagline && mergedProfile.service_area && mergedProfile.phone && mergedProfile.services.length);

  const robotsAudit = auditRobotsForAiBots(settings.robots_txt_snapshot || '');
  const estUrl = absoluteIntakeUrl(settings.public_estimator_url, appUrl);
  const bookUrl = absoluteIntakeUrl(settings.booking_url, appUrl);
  const llmsTxt = buildProjectLlmsTxt({
    profile: mergedProfile,
    snapshots: approvedSnapshots,
    cityProofs: approvedCityProofs,
    estimatorUrl: estUrl,
    bookingUrl: bookUrl,
    aiBookingFeed,
    appUrl,
  });
  const llmsAudit = auditLlmsTxt(llmsTxt);
  const agentCard = buildProjectAgentCard({
    profile: mergedProfile,
    snapshots: approvedSnapshots,
    cityProofs: approvedCityProofs,
    gateSummary,
    estimatorUrl: estUrl,
    bookingUrl: bookUrl,
    aiBookingFeed,
    appUrl,
  });
  const readiness = scoreAgenticReadiness({
    searchBotsReady: robotsAudit.present && robotsAudit.search_bots_ready,
    profilePublic,
    profileComplete,
    llmsValid: llmsAudit.valid,
    agentCardEnabled: settings.agent_discovery_enabled && profilePublic,
    approvedSnapshotCount: approvedSnapshots.length,
    approvedCityProofCount: approvedCityProofs.length,
    hasEstimatorOrBookingUrl: !!(estUrl || bookUrl || aiBookingFeed),
  });

  return {
    readiness,
    profilePublic,
    profileComplete,
    robotsAudit,
    llmsAudit,
    settings,
    approvedSnapshots,
    approvedCityProofs,
    gateSummary,
    aiBookingFeed,
    llmsTxt,
    agentCard,
  };
}

export async function resolvePublicAgentDiscovery(rawDomain, { appUrl = config.appUrl } = {}) {
  if (!config.seo?.field2029) return null;
  const profile = await findPublicProfile(rawDomain);
  if (!profile) return null;
  const settingsRow = await one(
    'SELECT * FROM seo_agentic_settings WHERE workspace_id = ? AND project_id = ?',
    [profile.workspace_id, profile.project_id],
  );
  if (!settingsRow || Number(settingsRow.agent_discovery_enabled) !== 1) return null;
  const settings = {
    agent_discovery_enabled: true,
    expose_ai_booking: Number(settingsRow.expose_ai_booking) === 1,
    public_estimator_url: String(settingsRow.public_estimator_url || ''),
    booking_url: String(settingsRow.booking_url || ''),
  };
  const [snapRows, proofRows, gateSummary, aiBookingFeed] = await Promise.all([
    q("SELECT * FROM seo_field_evidence_snapshots WHERE workspace_id = ? AND project_id = ? AND status = 'approved' ORDER BY approved_at DESC, id DESC LIMIT 25", [profile.workspace_id, profile.project_id]),
    q("SELECT * FROM seo_field_city_proofs WHERE workspace_id = ? AND project_id = ? AND status = 'approved' ORDER BY approved_at DESC, id DESC LIMIT 25", [profile.workspace_id, profile.project_id]).catch(() => []),
    getGateSummary(profile.workspace_id),
    resolveAiBookingFeed(profile.workspace_id, profile.project_id, settings, appUrl),
  ]);
  const snapshots = snapRows.map(shapeSnapshot);
  const cityProofs = proofRows.map(shapeCityProof);
  const estUrl = absoluteIntakeUrl(settings.public_estimator_url, appUrl);
  const bookUrl = absoluteIntakeUrl(settings.booking_url, appUrl);
  const llmsTxt = buildProjectLlmsTxt({ profile, snapshots, cityProofs, estimatorUrl: estUrl, bookingUrl: bookUrl, aiBookingFeed, appUrl });
  const agentCard = buildProjectAgentCard({ profile, snapshots, cityProofs, gateSummary, estimatorUrl: estUrl, bookingUrl: bookUrl, aiBookingFeed, appUrl });
  const proofFeed = buildPublicProofFeed({ profile, snapshots, cityProofs, gateSummary, aiBookingFeed, appUrl });
  const combinedJsonLd = buildCombinedEvidenceJsonLd({ profile, snapshots, cityProofs, appUrl });
  return { profile, llmsTxt, agentCard, proofFeed, combinedJsonLd };
}
