// src/field/measurement-feed.js — G-11: the measurement-provider feed seam (EagleView / Hover / GAF-class).
//
// What exists today and is NOT rebuilt here: file imports of vendor reports (GAF/EagleView XML in
// src/field/measure-import.js, Hover summarized JSON in src/field/hover-import.js) landing as field_measures
// rows with sources import_gaf / import_eagleview / import_hover. Those are manual uploads.
//
// What this module adds: the live-feed path up to the credential seam.
//   - A provider registry + config read from env (MEASURE_FEED_<PROVIDER>_API_KEY). A key value is never
//     returned, logged, or stored — feedConfig() reports only configured true/false and the missing
//     variable's NAME.
//   - normalizeVendorPayload(): a delivered provider payload (canonical JSON totals, or a Hover summarized
//     JSON body read by the existing Hover reader) becomes the totals shape the rest of Field already uses.
//   - benchmarkFromVendorMeasure(): a vendor measure's totals + its job's pin become a measure-gate
//     benchmark (src/field/measure-gate.js parseBenchmarks shape). This is how G-11 data feeds G-12: the
//     vendor's figures are the BENCHMARK our own drawn/auto measures are checked against. The vendor
//     measure itself stays accuracy='unverified' and never counts toward the gate (GATE_SOURCES rule).
//   - Feed orders (migration 945): createFeedOrder records the order attempt on the job. With no key
//     configured the order is 'needs_config', carries the exact owner step, has cost_cents NULL (no cost
//     is invented), and NOTHING is sent to any provider. With a key configured the order is 'draft' —
//     placing it against the provider's live API is the owner-gated next step (no provider account, API
//     spec, or spend was authorized for this build), so this module performs no network calls at all.
//   - accuracySourceLabel(): the one wording for "where did these numbers come from" on estimates and
//     measure reads, so the accuracy source is labeled wherever a figure is shown.
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { parseHoverSummarized, buildHoverMeasure } from './hover-import.js';
import { round2 } from './geometry.js';

export const PROVIDERS = {
  eagleview: { label: 'EagleView', envKey: 'MEASURE_FEED_EAGLEVIEW_API_KEY', importSource: 'import_eagleview' },
  hover: { label: 'Hover', envKey: 'MEASURE_FEED_HOVER_API_KEY', importSource: 'import_hover' },
  gaf: { label: 'GAF QuickMeasure', envKey: 'MEASURE_FEED_GAF_API_KEY', importSource: 'import_gaf' },
};
export const IMPORT_SOURCE_LABEL = { import_gaf: 'GAF QuickMeasure', import_eagleview: 'EagleView', import_hover: 'Hover' };

export function providerOf(provider) {
  const p = PROVIDERS[String(provider || '').toLowerCase()];
  if (!p) fail(400, `Unknown measurement provider "${String(provider || '').slice(0, 24)}" (choose eagleview, hover, or gaf)`);
  return { key: String(provider).toLowerCase(), ...p };
}

// Config view only: booleans + the missing variable's name. The key value never leaves this function's input.
export function feedConfig(env = process.env) {
  const providers = {};
  let configured_count = 0;
  for (const [key, p] of Object.entries(PROVIDERS)) {
    const configured = typeof env[p.envKey] === 'string' && env[p.envKey].trim().length > 0;
    if (configured) configured_count++;
    providers[key] = { label: p.label, configured, status: configured ? 'configured' : 'needs_config', missing: configured ? null : p.envKey };
  }
  return { providers, configured_count };
}

const TOTAL_KEYS = ['area_sqft', 'eave_ft', 'rake_ft', 'ridge_ft', 'hip_ft', 'valley_ft', 'step_ft', 'wall_ft', 'transition_ft', 'parapet_ft', 'curb_ft', 'facets'];
function totalsOf(input) {
  if (!input || typeof input !== 'object') fail(400, 'The provider payload has no totals object');
  const area = Number(input.area_sqft);
  if (!(area > 0)) fail(400, 'The provider payload totals.area_sqft must be above 0');
  const totals = { area_sqft: round2(area), squares: round2(area / 100) };
  for (const k of TOTAL_KEYS.slice(1)) totals[k] = input[k] == null ? null : round2(Number(input[k]) || 0);
  const by = Array.isArray(input.by_pitch) ? input.by_pitch : [];
  totals.by_pitch = by.map(b => ({ pitch: Math.round(Number(b?.pitch)), area_sqft: round2(Number(b?.area_sqft) || 0) }))
    .filter(b => Number.isFinite(b.pitch) && b.area_sqft > 0).sort((a, b) => a.pitch - b.pitch);
  if (!totals.by_pitch.length) fail(400, 'The provider payload totals.by_pitch must list the area at each pitch');
  totals.predominant_pitch = `${totals.by_pitch.slice().sort((a, b) => b.area_sqft - a.area_sqft)[0].pitch}/12`;
  return totals;
}

// A delivered provider payload → { provider, external_order_id, totals }. Accepts an object or JSON text.
// Hover payloads in the summarized-JSON shape are read by the existing Hover reader, not a second parser.
export function normalizeVendorPayload(provider, payload) {
  const p = providerOf(provider);
  let data = payload;
  if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
    try { data = JSON.parse(String(payload)); } catch { fail(400, 'The provider payload is not valid JSON'); }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'The provider payload is not a JSON object');
  if (p.key === 'hover' && data.roof && typeof data.roof === 'object') {
    const built = buildHoverMeasure(parseHoverSummarized(Buffer.from(JSON.stringify(data))), { filename: 'feed.json' });
    return { provider: p.key, external_order_id: data.order_id != null ? String(data.order_id).slice(0, 120) : null, totals: built.totals };
  }
  return { provider: p.key, external_order_id: data.order_id != null ? String(data.order_id).slice(0, 120) : (data.id != null ? String(data.id).slice(0, 120) : null), totals: totalsOf(data.totals ?? data) };
}

// totals.by_pitch is [{pitch, area_sqft}] in measure totals and {pitch: area_sqft} in a gate benchmark;
// line totals map back through the gate's LINE_MAP names (only non-null, above-zero lines are carried).
const LINE_BACK = { eave_ft: 'EAVE', rake_ft: 'RAKE', ridge_ft: 'RIDGE', hip_ft: 'HIP', valley_ft: 'VALLEY', step_ft: 'STEPFLASH', wall_ft: 'FLASHING', transition_ft: 'BEND' };
export function benchmarkFromVendorMeasure({ measureId, source, totals, job }) {
  if (!IMPORT_SOURCE_LABEL[source]) fail(400, `Measure source "${String(source || '').slice(0, 24)}" is not a vendor import; only vendor measures become benchmarks`);
  const lat = job?.lat == null || job?.lat === '' ? NaN : Number(job.lat);
  const lng = job?.lng == null || job?.lng === '' ? NaN : Number(job.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) fail(400, 'The vendor measure\'s job has no job location (lat/lng), so it cannot be matched to a drawn measure by the gate');
  const t = totalsOf(totals);
  const by_pitch = {};
  for (const b of t.by_pitch) by_pitch[b.pitch] = b.area_sqft;
  const lines_ft = {};
  for (const [k, name] of Object.entries(LINE_BACK)) if (t[k] != null && Number(t[k]) > 0) lines_ft[name] = Number(t[k]);
  return { id: `vendor-measure-${Number(measureId)}`, lat, lng, area_sqft: t.area_sqft, by_pitch, lines_ft, faces: t.facets != null ? Number(t.facets) : null };
}

// The one accuracy-source wording. Vendor figures say whose they are and that the gate never counted them;
// a verified measure says it passed the benchmark gate; anything else says it is not yet verified.
export function accuracySourceLabel(measure) {
  if (!measure) return 'No measurement on file';
  if (measure.accuracy === 'verified') return 'Verified: passed the accuracy gate against vendor benchmarks (area within ±3 %)';
  const vendor = IMPORT_SOURCE_LABEL[measure.source];
  if (vendor) return `${vendor} measurement (the vendor's figures; not counted by the accuracy gate)`;
  if (measure.source === 'manual') return 'Typed totals (not measured; not counted by the accuracy gate)';
  return 'Measured in RankHub (not yet verified by the accuracy gate)';
}

// Record a feed order attempt on a job. No network call is made in either branch (see the header): without
// a key the order waits at needs_config with the owner step; with a key it waits at draft for the live-API step.
export async function createFeedOrder({ scope, jobId, provider }, env = process.env) {
  const p = providerOf(provider);
  const job = await q('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(jobId), scope.workspaceId, scope.projectId]);
  if (!job.length) fail(404, 'Job not found');
  const configured = feedConfig(env).providers[p.key].configured;
  const status = configured ? 'draft' : 'needs_config';
  const owner_step = configured
    ? 'Provider key is configured; placing live orders against the provider API is not enabled in this build.'
    : `Add ${p.envKey} to the server secrets (provider account + API key are owner-only), then re-order.`;
  const r = await q('INSERT INTO field_measure_feed_orders (workspace_id, project_id, job_id, provider, status, owner_step, created_by) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, Number(jobId), p.key, status, owner_step, scope.userId ?? null]);
  return { id: Number(r.insertId), job_id: Number(jobId), provider: p.key, provider_label: p.label, status, owner_step, cost_cents: null, external_order_id: null };
}

export async function listFeedOrders(scope, { jobId = null } = {}) {
  const rows = jobId
    ? await q('SELECT id, job_id, provider, status, external_order_id, cost_cents, measure_id, owner_step, created_at FROM field_measure_feed_orders WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId, Number(jobId)])
    : await q('SELECT id, job_id, provider, status, external_order_id, cost_cents, measure_id, owner_step, created_at FROM field_measure_feed_orders WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
  return rows.map(r => ({ ...r, id: Number(r.id), job_id: Number(r.job_id), measure_id: r.measure_id == null ? null : Number(r.measure_id), cost_cents: r.cost_cents == null ? null : Number(r.cost_cents), provider_label: PROVIDERS[r.provider]?.label || r.provider }));
}
