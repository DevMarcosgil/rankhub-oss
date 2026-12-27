// src/field/estimator.js — the Instant Estimator (migration 258, Roofr parity lane 3).
// The owner makes links and types their own prices (Field > Instant Estimator); a homeowner opens /estimate/<token>, types an
// address and contact details, and a lead lands in the CRM (source "instant estimator") with a Field job card. A price range
// shows only when src/field/estimator-core.js decide() says all three gates hold. Tokens are stored as SHA-256 only (253).
import { computeCurrentEstimateHash, matchesPriorEstimateHash } from './roofr-estimator-compat.js';
import { q, one } from '../db.js';
import { priceBuildings, financingDetails } from './estimator-buildings.js';
import { hashToken, tokenHint, newUrlToken } from '../util/token-hash.js';
import { fail, tx, str, emailOf, createContact, createOpportunity, createTask, createTaskTx, activity, insertNote, ensurePipeline } from '../crm/store.js';
import { scheduleFollowup } from '../crm/followups.js';
import { createJobTx, writeLog } from './store.js';
import { geocodeAddress, geocodeEnabled, PIN_PRECISIONS } from './jobs-org.js';
import { distanceM, MATCH_RADIUS_M } from './measure-gate.js';
import { accuracySourceLabel } from './measurement-feed.js';
import { optionsOf } from './estimator-brand.js';
import { MATERIALS, BANDS, GATE_REQUIRED, MAX_CENTS_PER_SQ, decide, bandOfTotals, centsOfDollars, normAddress, parseQuestions } from './estimator-core.js';
import { BAND_KEYS, buildCards, roofFromFootprint, roofNumbers, parseMaterialsForm, parseQuestionSet, cleanQuestionSet, readAnswers, checkContact, safeUrl, funnelOf, NOTICE_MAX, PRINT_MAX, PENDING_MAX, AUTO_CAP_MAX, BAND_RISE, publicBusinessName, readStructures, storiesOf, storiesLabel, pitchFactor, BAND_LABEL } from './estimator-pages.js';
import * as measure from './measure.js';
import { measureDeps } from './measure.js';
import { sourceFor, upstreamUrl } from './imagery-sources.js';
import * as footprints from './footprints.js';
import { pushEstimatorLead } from '../integrations/ghl.js';
import { normalizeSite } from '../crm/public-intake.js';
import { captureLead } from '../leads/store.js';
import { classifySource, classifyTown } from '../leads/tracking.js';

// The measure hand-off (migration 497). Tests replace requestAuto or tileFor; production calls the real ones.
// ESTIMATOR_AUTO_MEASURE defaults off. A link also needs its own switch and a daily cap above 0.
export const estimatorDeps = {
  requestAuto: (scope, input) => measure.requestAuto(scope, input),
  tileFor: (lng, lat) => measureDeps.tileFor(lng, lat),
  pushLead: (input) => pushEstimatorLead(input),
  fetch: (...args) => globalThis.fetch(...args),
};
export const MANUAL_LABEL = "Doesn't look right? Switch to manual";
// Two warranties, kept apart. Acme Roofing's is workmanship. GAF's is the manufacturer warranty.
// The exact GAF words are the only manufacturer wording used. The tool does not register either one.
export const GAF_CERTIFIED = 'GAF Certified';
export const CRAFT_WARRANTY = 'one-year craftsmanship warranty';
export const WARRANTY_LINE = 'System Plus Limited Warranty on a Lifetime Roofing System';
export const WARRANTY_PERIOD = 'a 50-year Smart Choice Protection Period.';
export function autoMeasureEnabled(env = process.env) {
  const v = String(env.ESTIMATOR_AUTO_MEASURE ?? '').trim().toLowerCase();
  return v === '1' || v === 'on' || v === 'true';
}
const AUTO_TASK = 'Check auto measure, then send proposal';
const logReader = { run: (sql, args) => q(sql, args) };

export const LEAD_SOURCE = 'instant estimator';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const jsonOf = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

// ---------- owner side: links ----------
export async function listEstimators(scope) {
  const rows = await q('SELECT id, name, token_hint, questions, active, created_at, brand_color, show_team, team_user_ids, show_booking, booking_calendar_id, show_reviews, show_showcase, showcase_link_id, range_lower_pct, range_upper_pct, rounding, financing_on, financing_months, financing_apr_bp, financing_url, require_phone, sms_consent_on, terms_url, typed_footprint, question_set, notice_text, no_print, print_text, auto_measure, pending_text, auto_daily_cap FROM field_estimators WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
  const ev = await q('SELECT estimator_id, step, COUNT(DISTINCT session_key) AS n FROM field_estimator_events WHERE workspace_id=? AND project_id=? GROUP BY estimator_id, step', [scope.workspaceId, scope.projectId]);
  const subs = await q('SELECT estimator_id, COUNT(*) AS n, SUM(shown_low_cents IS NOT NULL) AS priced FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? GROUP BY estimator_id', [scope.workspaceId, scope.projectId]);
  const by = new Map(subs.map((s) => [Number(s.estimator_id), s]));
  return rows.map((r) => ({ id: Number(r.id), name: r.name, token_hint: r.token_hint, active: !!r.active, created_at: r.created_at, questions: r.questions ? jsonOf(r.questions) : [], options: optionsOf(r), flow: flowOf(r), funnel: funnelOf(ev.filter((e) => Number(e.estimator_id) === Number(r.id))), leads: Number(by.get(Number(r.id))?.n || 0), priced: Number(by.get(Number(r.id))?.priced || 0) }));
}

// The address is returned once, here, and never stored. A lost link is replaced with regenerate, not looked up.
export async function createEstimator(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const questions = parseQuestions(input.questions);
  const token = newUrlToken();
  const r = await q('INSERT INTO field_estimators (workspace_id, project_id, name, token_hash, token_hint, lead_source, questions, active, created_by) VALUES (?,?,?,?,?,?,?,1,?)',
    [scope.workspaceId, scope.projectId, name, hashToken(token), tokenHint(token), LEAD_SOURCE, JSON.stringify(questions), scope.userId ?? null]);
  return { id: Number(r.insertId), token, token_hint: tokenHint(token), path: `/estimate/${token}` };
}
async function ownedEstimator(scope, id) {
  const row = await one('SELECT id FROM field_estimators WHERE id=? AND workspace_id=? AND project_id=?', [Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Estimator link not found');
  return row;
}
export async function setEstimatorActive(scope, input) {
  const row = await ownedEstimator(scope, input.id);
  const on = input.active === true || input.active === '1' || input.active === 1 || input.active === 'true';
  await q('UPDATE field_estimators SET active=? WHERE id=? AND workspace_id=? AND project_id=?', [on ? 1 : 0, row.id, scope.workspaceId, scope.projectId]);
  return { id: Number(row.id), active: on };
}
export async function updateEstimator(scope, input) {
  const row = await ownedEstimator(scope, input.id);
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  await q('UPDATE field_estimators SET name=?, questions=? WHERE id=? AND workspace_id=? AND project_id=?', [name, JSON.stringify(parseQuestions(input.questions)), row.id, scope.workspaceId, scope.projectId]);
  return { id: Number(row.id) };
}
export async function regenerateEstimator(scope, input) {
  const row = await ownedEstimator(scope, input.id);
  const token = newUrlToken();
  await q('UPDATE field_estimators SET token_hash=?, token_hint=? WHERE id=? AND workspace_id=? AND project_id=?', [hashToken(token), tokenHint(token), row.id, scope.workspaceId, scope.projectId]);
  return { id: Number(row.id), token, token_hint: tokenHint(token), path: `/estimate/${token}` };
}

// The per-link settings of the homeowner flow (migration 328), as the owner's form and the public page read them.
export function flowOf(r) {
  const n = (v) => (v == null ? null : Number(v));
  return {
    range_lower_pct: Number(r.range_lower_pct || 0), range_upper_pct: Number(r.range_upper_pct || 0), rounding: r.rounding === 'step' ? 'step' : 'exact',
    financing_on: !!Number(r.financing_on || 0), financing_months: n(r.financing_months), financing_apr_bp: n(r.financing_apr_bp), financing_url: r.financing_url || '',
    require_phone: !!Number(r.require_phone || 0), sms_consent_on: !!Number(r.sms_consent_on || 0), terms_url: r.terms_url || '', typed_footprint: !!Number(r.typed_footprint || 0),
    question_set: cleanQuestionSet(r.question_set),
    notice_text: String(r.notice_text || ''), no_print: !!Number(r.no_print || 0), print_text: String(r.print_text || ''),
    auto_measure: !!Number(r.auto_measure || 0), pending_text: String(r.pending_text || ''),
    auto_daily_cap: r.auto_daily_cap == null || r.auto_daily_cap === '' ? 0 : Number(r.auto_daily_cap),
  };
}
const onOf = (v) => v === true || v === 1 || v === '1' || v === 'on' || v === 'true';
// Owner form for one link: how wide and how rounded the range is, the financing line, the contact rules and the typed questions.
export async function saveFlow(scope, input) {
  const row = await ownedEstimator(scope, input.id);
  const pct = (v, max, label) => { const t = String(v ?? '').trim(); if (!t) return 0; if (!/^\d{1,3}$/.test(t) || Number(t) > max) fail(400, `${label}: type a whole number from 0 to ${max}.`); return Number(t); };
  const lower = pct(input.range_lower_pct, 50, 'Range below'); const upper = pct(input.range_upper_pct, 100, 'Range above');
  const rounding = input.rounding === 'step' ? 'step' : 'exact';
  const finOn = onOf(input.financing_on); let months = null; let aprBp = null;
  if (finOn) {
    months = Number(String(input.financing_months ?? '').trim()); const apr = String(input.financing_apr ?? '').trim();
    if (!Number.isInteger(months) || months < 1 || months > 360) fail(400, 'Financing: type the number of months, 1 to 360.');
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(apr) || Number(apr) > 50) fail(400, 'Financing: type the yearly rate in percent, for example 6.5.');
    aprBp = Math.round(Number(apr) * 100);
  }
  const rawFin = String(input.financing_url ?? '').trim(); const finUrl = safeUrl(rawFin);
  if (rawFin && !finUrl) fail(400, 'Financing link: type a full web address that starts with https://.');
  const rawTerms = String(input.terms_url ?? '').trim(); const termsUrl = safeUrl(rawTerms);
  if (rawTerms && !termsUrl) fail(400, 'Terms link: type a full web address that starts with https://.');
  const textOf = (v, max, label) => {
    const t = String(v ?? '').replace(/\r\n/g, '\n').trim();
    if (t.length > max) fail(400, `${label}: ${max} characters at most.`);
    return t || null;
  };
  const notice = textOf(input.notice_text, NOTICE_MAX, 'Notice');
  const printText = textOf(input.print_text, PRINT_MAX, 'Print text');
  const pending = textOf(input.pending_text, PENDING_MAX, 'Pending text');
  const capRaw = String(input.auto_daily_cap ?? '').trim();
  let cap = null;
  if (capRaw) {
    if (!/^\d{1,4}$/.test(capRaw) || Number(capRaw) > AUTO_CAP_MAX) fail(400, `Daily cap: type a whole number from 0 to ${AUTO_CAP_MAX}, or leave it blank.`);
    cap = Number(capRaw);
  }
  await q('UPDATE field_estimators SET range_lower_pct=?, range_upper_pct=?, rounding=?, financing_on=?, financing_months=?, financing_apr_bp=?, financing_url=?, require_phone=?, sms_consent_on=?, terms_url=?, typed_footprint=?, question_set=?, notice_text=?, no_print=?, print_text=?, auto_measure=?, pending_text=?, auto_daily_cap=? WHERE id=? AND workspace_id=? AND project_id=?',
    [lower, upper, rounding, finOn ? 1 : 0, months, aprBp, finUrl || null, onOf(input.require_phone) ? 1 : 0, onOf(input.sms_consent_on) ? 1 : 0, termsUrl || null, onOf(input.typed_footprint) ? 1 : 0, JSON.stringify(parseQuestionSet(input)),
      notice, onOf(input.no_print) ? 1 : 0, printText, onOf(input.auto_measure) ? 1 : 0, pending, cap, row.id, scope.workspaceId, scope.projectId]);
  return { id: Number(row.id) };
}

// ---------- owner side: materials (migration 328; nothing seeded) ----------
const MAT_COLS = 'id, name, description, sort, active, low_low_cents, low_high_cents, medium_low_cents, medium_high_cents, steep_low_cents, steep_high_cents, flat_low_cents, flat_high_cents, story_cents_per_sq';
const matOf = (r) => {
  const o = { id: Number(r.id), name: r.name, description: r.description || '', sort: Number(r.sort), active: !!Number(r.active), story_cents_per_sq: r.story_cents_per_sq == null ? null : Number(r.story_cents_per_sq) };
  for (const b of BAND_KEYS) { o[`${b}_low_cents`] = r[`${b}_low_cents`] == null ? null : Number(r[`${b}_low_cents`]); o[`${b}_high_cents`] = r[`${b}_high_cents`] == null ? null : Number(r[`${b}_high_cents`]); }
  return o;
};
export async function listMaterials(scope) {
  const rows = await q(`SELECT ${MAT_COLS} FROM field_estimator_materials WHERE workspace_id=? AND project_id=? ORDER BY sort, id LIMIT 50`, [scope.workspaceId, scope.projectId]);
  return rows.map(matOf);
}
// Replaces the owner's list with the rows on the form (m0_ to m11_). Nothing is written until every row passed.
export async function saveMaterials(scope, input) {
  let rows;
  try { rows = parseMaterialsForm(input, centsOfDollars, MAX_CENTS_PER_SQ); } catch (e) { fail(400, e.message); }
  await tx(async (db) => {
    await db.run('DELETE FROM field_estimator_materials WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    let sort = 0;
    for (const m of rows) {
      await db.run('INSERT INTO field_estimator_materials (workspace_id, project_id, name, description, sort, active, low_low_cents, low_high_cents, medium_low_cents, medium_high_cents, steep_low_cents, steep_high_cents, flat_low_cents, flat_high_cents, story_cents_per_sq, updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, m.name, m.description, sort++, m.active ? 1 : 0, m.low_low_cents, m.low_high_cents, m.medium_low_cents, m.medium_high_cents, m.steep_low_cents, m.steep_high_cents, m.flat_low_cents, m.flat_high_cents, m.story_cents_per_sq, scope.userId ?? null]);
    }
  });
  return { saved: rows.length };
}

// One row per step a visitor reached; the visitor is the random id the page carries. Never throws: a log must not cost a lead.
export async function logEvent(est, step, sessionKey) {
  if (!UUID.test(String(sessionKey || ''))) return;
  try { await q('INSERT INTO field_estimator_events (workspace_id, project_id, estimator_id, step, session_key) VALUES (?,?,?,?,?)', [est.workspace_id, est.project_id, est.id, String(step).slice(0, 24), sessionKey]); } catch { /* analytics only */ }
}

// ---------- owner side: prices (integer cents, typed by the owner, nothing seeded) ----------
export async function listPrices(scope) {
  const rows = await q('SELECT material, pitch_band, low_cents_per_sq, high_cents_per_sq FROM field_estimator_prices WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ material: r.material, pitch_band: r.pitch_band, low_cents_per_sq: Number(r.low_cents_per_sq), high_cents_per_sq: Number(r.high_cents_per_sq) }));
}
// Dollars per square in the form fields (low_<material>_<band>, high_<material>_<band>). A blank pair deletes that row;
// a half-filled pair is refused. A field that was not on the form is left alone.
export async function savePrices(scope, input) {
  const writes = []; const clears = [];
  for (const m of Object.keys(MATERIALS)) for (const b of Object.keys(BANDS)) {
    const loIn = input[`low_${m}_${b}`]; const hiIn = input[`high_${m}_${b}`];
    if (loIn === undefined && hiIn === undefined) continue;
    const lo = String(loIn ?? '').trim(); const hi = String(hiIn ?? '').trim();
    if (!lo && !hi) { clears.push([m, b]); continue; }
    const low = centsOfDollars(lo); const high = centsOfDollars(hi);
    const label = `${MATERIALS[m]}, ${BANDS[b]}`;
    if (low == null || high == null || low <= 0 || high <= 0) fail(400, `${label}: type both a low and a high price per square in dollars, for example 450 or 450.50.`);
    if (low > MAX_CENTS_PER_SQ || high > MAX_CENTS_PER_SQ) fail(400, `${label}: that price is too large.`);
    if (high < low) fail(400, `${label}: the high price cannot be below the low price.`);
    writes.push([m, b, low, high]);
  }
  // Nothing is written until every row passed, so a refused save changes nothing.
  const saved = []; const cleared = [];
  for (const [m, b, low, high] of writes) {
    await q('INSERT INTO field_estimator_prices (workspace_id, project_id, material, pitch_band, low_cents_per_sq, high_cents_per_sq, updated_by) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE low_cents_per_sq=VALUES(low_cents_per_sq), high_cents_per_sq=VALUES(high_cents_per_sq), updated_by=VALUES(updated_by)',
      [scope.workspaceId, scope.projectId, m, b, low, high, scope.userId ?? null]);
    saved.push(`${m}/${b}`);
  }
  for (const [m, b] of clears) {
    const r = await q('DELETE FROM field_estimator_prices WHERE workspace_id=? AND project_id=? AND material=? AND pitch_band=?', [scope.workspaceId, scope.projectId, m, b]);
    if (r.affectedRows) cleared.push(`${m}/${b}`);
  }
  return { saved, cleared };
}

// ---------- the three gates ----------
// 1. The workspace has a passing accuracy gate: at least four measures runGate() marked accuracy='verified'.
export async function gatePasses(workspaceId) {
  const r = await one("SELECT COUNT(*) AS n FROM field_measures WHERE workspace_id=? AND accuracy='verified'", [workspaceId]);
  return Number(r.n) >= GATE_REQUIRED;
}
// 3. A roof area for the address: the newest FINAL drawn measure (draw or draw+lidar; typed totals never count) on a job with
// the same address, else on a job whose pin is within 30 m of the geocoded address. area is null when there is none.
// pin is the precise geocode already used for that lookup, so the new job can carry it without a second lookup.
async function roofLookup(scope, address, { geocode = true, geocoder = null } = {}) {
  const measureOn = async (jobIds) => {
    if (!jobIds.length) return null;
    const m = await one(`SELECT id, totals FROM field_measures WHERE workspace_id=? AND project_id=? AND job_id IN (${jobIds.map(() => '?').join(',')}) AND status='final' AND source IN ('draw','draw+lidar') ORDER BY id DESC LIMIT 1`, [scope.workspaceId, scope.projectId, ...jobIds]);
    if (!m) return null;
    const totals = jsonOf(m.totals);
    return Number(totals?.area_sqft) > 0 ? { measure_id: Number(m.id), area_sqft: Number(totals.area_sqft), totals } : null;
  };
  const none = { area: null, pin: null };
  const want = normAddress(address);
  if (!want) return none;
  const jobs = await q("SELECT id, address, lat, lng FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND address <> '' ORDER BY id DESC LIMIT 5000", [scope.workspaceId, scope.projectId]);
  const same = await measureOn(jobs.filter((j) => normAddress(j.address) === want).map((j) => Number(j.id)));
  if (same) return { area: same, pin: null };
  // The built-in geocoder runs only when the app has geocoding switched on; a geocoder passed in (tests) always runs.
  if (!geocode || (!geocoder && !geocodeEnabled())) return none;
  let hit = null;
  try { hit = await (geocoder || geocodeAddress)(String(address)); } catch { hit = null; }
  if (!hit || !PIN_PRECISIONS.includes(hit.precision || 'rooftop')) return none;
  const lat = Number(hit.lat); const lng = Number(hit.lng);
  const pin = Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  const dist = (j) => distanceM(hit.lat, hit.lng, Number(j.lat), Number(j.lng));
  const near = jobs.filter((j) => j.lat != null && j.lng != null && dist(j) <= MATCH_RADIUS_M).sort((a, b) => dist(a) - dist(b));
  return { area: await measureOn(near.map((j) => Number(j.id))), pin };
}
export async function roofAreaFor(scope, address, opts) {
  return (await roofLookup(scope, address, opts)).area;
}

function autoArmed(flow) {
  return autoMeasureEnabled() && !!flow?.auto_measure && Number(flow.auto_daily_cap) > 0;
}
async function logAuto(scope, jobId, said) {
  try { await writeLog(logReader, scope, jobId, 'system', said, { source: 'app' }); } catch { /* a log line must not cost the lead */ }
}
// After the job exists: queue one unverified draft from the pin when the lead has no roof area and every switch is on.
// A refusal, a missing tile, or a full daily cap is one log line. The lead is already saved.
async function maybeAutoMeasure({ scope, est, flow, job, decision, contactId, submissionId }) {
  try {
    if (decision?.reason !== 'no_area' || decision.show) return;
    if (!autoArmed(flow)) return;
    if (job.lat == null || job.lng == null) {
      await logAuto(scope, job.id, 'Auto measure skipped: this job has no pin.');
      return;
    }
    const tile = estimatorDeps.tileFor(Number(job.lng), Number(job.lat));
    if (!tile || !tile.copc) {
      await logAuto(scope, job.id, 'Auto measure skipped: no range-readable LiDAR tile covers this pin.');
      return;
    }
    const used = await one('SELECT COUNT(*) AS n FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND estimator_id=? AND auto_requested=1 AND created_at >= UTC_DATE()', [scope.workspaceId, scope.projectId, est.id]);
    if (Number(used?.n || 0) >= Number(flow.auto_daily_cap)) {
      await logAuto(scope, job.id, 'Auto measure skipped: the daily cap for this link is reached.');
      return;
    }
    try {
      await estimatorDeps.requestAuto(scope, { job_id: job.id });
    } catch (e) {
      const refused = e && (e.statusCode === 409 || e.status === 409);
      await logAuto(scope, job.id, refused ? `Auto measure was refused: ${String(e.message || '').slice(0, 180)}` : `Auto measure did not start: ${String(e.message || e).slice(0, 180)}`);
      return;
    }
    await q('UPDATE field_estimator_submissions SET auto_requested=1 WHERE id=? AND workspace_id=? AND project_id=?', [submissionId, scope.workspaceId, scope.projectId]);
    await createTaskTx(scope, { contact_id: contactId, title: AUTO_TASK, due_at: new Date(Date.now() + 86400000).toISOString() });
  } catch (e) {
    await logAuto(scope, job?.id, `Auto measure did not start: ${String(e?.message || e).slice(0, 180)}`);
  }
}

// ---------- public side ----------
// If the link name is a domain that uniquely matches a project in the same
// workspace, that project receives the lead (and its prices and brand).
// Otherwise the project_id stored on the row is used. Resolution never leaves
// the workspace the token already belongs to.
// A lookup that errors keeps the stored project: a public lead is never dropped over a routing lookup.
export async function destinationProjectId(workspaceId, name, fallbackId, lookup = q) {
  const fallback = Number(fallbackId);
  try {
    const host = normalizeSite(name);
    if (!host) return fallback;
    const rows = await lookup('SELECT id, domain FROM projects WHERE workspace_id=?', [workspaceId]);
    const hits = rows.filter((r) => normalizeSite(r.domain) === host);
    return hits.length === 1 ? Number(hits[0].id) : fallback;
  } catch { return fallback; }
}

// The link's row by its token, or null (malformed, unknown, replaced or turned off all look the same).
export async function estimatorByToken(token) {
  const t = String(token || '');
  if (!TOKEN.test(t)) return null;
  const row = await one('SELECT id, workspace_id, project_id, name, lead_source, questions FROM field_estimators WHERE token_hash=? AND active=1', [hashToken(t)]);
  if (!row) return null;
  const storedProjectId = Number(row.project_id);
  const projectId = await destinationProjectId(Number(row.workspace_id), row.name, storedProjectId);
  // R5b (261): the page options, read with the scope the link's own row gave.
  const look = await one('SELECT brand_color, show_team, team_user_ids, show_booking, booking_calendar_id, show_reviews, show_showcase, showcase_link_id FROM field_estimators WHERE id=? AND workspace_id=? AND project_id=?', [row.id, row.workspace_id, storedProjectId]);
  // Brand Kit (D9): a link with no colour of its own defaults to the approved
  // kit's primary. Links with their own colour are never overridden.
  if (look && !look.brand_color) {
    try { const kit = await (await import('../brand-kit.js')).brandKitFor(Number(row.workspace_id), storedProjectId); if (kit && kit.source === 'kit' && kit.primary) look.brand_color = kit.primary; } catch { /* kit is a default, never a blocker */ }
  }
  // Migration 328: the flow settings and the owner's materials. Both are empty / off for a link that never used them.
  const flowRow = await one('SELECT range_lower_pct, range_upper_pct, rounding, financing_on, financing_months, financing_apr_bp, financing_url, require_phone, sms_consent_on, terms_url, typed_footprint, question_set, notice_text, no_print, print_text, auto_measure, pending_text, auto_daily_cap FROM field_estimators WHERE id=? AND workspace_id=? AND project_id=?', [row.id, row.workspace_id, storedProjectId]);
  const mats = await listMaterials({ workspaceId: Number(row.workspace_id), projectId });
  const project = await one('SELECT name,domain FROM projects WHERE workspace_id=? AND id=?', [row.workspace_id, projectId]);
  const crrWarranty = !!project && (project.name.trim().toLowerCase() === 'Acme Roofing' || normalizeSite(project.domain) === 'acmeroofing.example');
  return { id: Number(row.id), workspace_id: Number(row.workspace_id), project_id: projectId, crrWarranty, name: row.name, lead_source: row.lead_source, questions: row.questions ? jsonOf(row.questions) : [], brand: optionsOf(look || {}), flow: flowOf(flowRow || {}), materials: mats.filter((m) => m.active) };
}

// The name printed on the public form and the PDF. Never the workspace name of an internal plan.
// Payment settings are this link's project. The company profile (trade, then legal) is the workspace's public name.
export async function publicBrandOf(est) {
  const [ws, pay, profile] = await Promise.all([
    one('SELECT name, plan FROM workspaces WHERE id=?', [est.workspace_id]),
    one('SELECT business_name FROM crm_payment_settings WHERE workspace_id=? AND project_id=?', [est.workspace_id, est.project_id]),
    one('SELECT trade_name, legal_name FROM workspace_profile WHERE workspace_id=?', [est.workspace_id]),
  ]);
  return publicBusinessName({
    workspaceName: ws?.name || '',
    workspacePlan: ws?.plan || '',
    businessName: pay?.business_name || '',
    tradeName: profile?.trade_name || '',
    legalName: profile?.legal_name || '',
  });
}

const publicResult = (row, extra = {}) => ({ ...extra, results: row.results ? jsonOf(row.results) : null, request_key: row.request_key, chosen_material: row.chosen_material || null, received: true, price: row.shown_low_cents != null ? { low_cents: Number(row.shown_low_cents), high_cents: Number(row.shown_high_cents) } : null, locked_reason: row.locked_reason || null });

async function submissionOf(est, requestKey, db = null) {
  if (!UUID.test(String(requestKey || ''))) fail(400, 'Reload this page and try again.');
  const row = await (db ? db.get : one)(`SELECT * FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND estimator_id=? AND request_key=?${db ? ' FOR UPDATE' : ''}`, [est.workspace_id, est.project_id, est.id, requestKey]);
  if (!row) fail(404, 'Submit the form first.');
  return row;
}

// The newest measure on the lead's job, if it already has an area. Accuracy stays whatever the row stored.
async function measuredOf(scope, jobId, db) {
  if (!jobId) return null;
  const m = await db.get('SELECT id, source, status, accuracy, totals FROM field_measures WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId, jobId]);
  if (!m) return null;
  const totals = jsonOf(m.totals);
  const sqft = Math.round(Number(totals?.area_sqft || 0));
  if (!(sqft > 0)) return null;
  return { id: Number(m.id), source: m.source, status: m.status, accuracy: m.accuracy, sqft, squares: Math.round((sqft / 100) * 10) / 10, totals };
}

// A range from the owner's typed prices and an area we already have. The accuracy gate still has to pass.
// Nothing here writes accuracy='verified' or a price the owner did not type.
async function rangeForArea(est, scope, { areaSqft, totals, material, band, stories }, db) {
  const verified = await db.get("SELECT COUNT(*) AS n FROM field_measures WHERE workspace_id=? AND accuracy='verified'", [est.workspace_id]);
  const gate = Number(verified.n) >= GATE_REQUIRED;
  const flow = est.flow || flowOf({});
  const useBand = band || bandOfTotals(totals) || '';
  if (!gate) return { show: false, reason: 'gate' };
  if (est.materials?.length) {
    if (!useBand) return { show: false, reason: 'no_choice' };
    const cards = buildCards({ materials: est.materials, areaSqft, band: useBand, stories, rangeLowerPct: flow.range_lower_pct, rangeUpperPct: flow.range_upper_pct, rounding: flow.rounding, financing: { on: flow.financing_on, months: flow.financing_months, apr_bp: flow.financing_apr_bp } });
    if (!cards.length) return { show: false, reason: 'no_price' };
    return { show: true, band: useBand, range: { low_cents: Math.min(...cards.map((c) => c.low_cents)), high_cents: Math.max(...cards.map((c) => c.high_cents)) }, cards };
  }
  const price = material && useBand ? await db.get('SELECT low_cents_per_sq, high_cents_per_sq FROM field_estimator_prices WHERE workspace_id=? AND project_id=? AND material=? AND pitch_band=?', [scope.workspaceId, scope.projectId, material, useBand]) : null;
  const decision = decide({ gate, price, area: { area_sqft: areaSqft }, material, band: useBand });
  return { ...decision, band: useBand, cards: null };
}

// The submission lock serializes review, manual edits and proposal choices. An already requested
// proposal keeps its shown snapshot; changing it requires a new estimate, not rewriting that choice.
export async function reviewEstimate(est, requestKey) {
  return tx(async db => reviewIn(db, est, await submissionOf(est, requestKey, db)));
}

async function reviewIn(db, est, row, { refresh = false } = {}) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  // What the result page needs beyond the price: whether the documents are unlocked (the contact on
  // file has both an email and a phone — the owner's rule for releasing the PDF) and whether the
  // homeowner already asked a person to measure the roof.
  const contact = row.contact_id ? await db.get('SELECT email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [row.contact_id, scope.workspaceId, scope.projectId]) : null;
  const human = await db.get("SELECT id FROM field_estimator_events WHERE workspace_id=? AND project_id=? AND estimator_id=? AND session_key=? AND step='measure_request' LIMIT 1", [est.workspace_id, est.project_id, est.id, row.request_key]);
  const extra = { docs_ready: !!(contact && String(contact.email || '').trim() && String(contact.phone || '').trim()), human_requested: !!human };
  if (row.results && jsonOf(row.results)?.buildings) return publicResult(row, extra);
  if (row.chosen_at) {
    const sqft = Number(row.roof_sqft);
    return { ...publicResult(row, extra), measured: sqft > 0 ? { sqft, squares: Math.round(sqft / 10) / 10, source: row.roof_source } : null };
  }
  const measured = await measuredOf(scope, row.job_id, db);
  if (measured && (refresh || row.shown_low_cents == null || Number(row.roof_sqft) !== measured.sqft)) {
    const priced = await rangeForArea(est, scope, { areaSqft: measured.sqft, totals: measured.totals, material: row.material, band: row.pitch_band, stories: row.stories }, db);
    const source = measured.source === 'manual' ? 'typed' : 'measure';
    const results = priced.show && priced.cards ? { cards: priced.cards, roof: roofNumbers({ area_sqft: measured.sqft, band: priced.band, source }), financing_url: est.flow?.financing_on ? est.flow.financing_url : '', financing: financingDetails(est.flow || {}) } : null;
    await db.run('UPDATE field_estimator_submissions SET shown_low_cents=?, shown_high_cents=?, locked_reason=?, roof_sqft=?, roof_source=?, results=?, pitch_band=? WHERE id=? AND workspace_id=? AND project_id=?',
      [priced.show ? priced.range.low_cents : null, priced.show ? priced.range.high_cents : null, priced.show ? null : priced.reason, measured.sqft, source, results ? JSON.stringify(results) : null, priced.band || row.pitch_band, row.id, scope.workspaceId, scope.projectId]);
    row = await db.get('SELECT * FROM field_estimator_submissions WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
  }
  return { ...publicResult(row, extra), measured: measured ? { sqft: measured.sqft, squares: measured.squares, source: measured.source, accuracy: measured.accuracy, status: measured.status, accuracy_source: accuracySourceLabel(measured) } : null };
}

export async function manualEstimate(est, input) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  return tx(async db => {
    const row = await submissionOf(est, input.request_key, db);
    if (!row.job_id) fail(404, 'Submit the form first.');
    if (row.chosen_at) fail(409, 'A proposal was already requested. Submit a new estimate to change the roof.');
    const band = (BANDS[input.pitch_band] || input.pitch_band === 'flat') ? String(input.pitch_band) : (row.pitch_band || 'medium');
    let rings = input.rings;
    if (typeof rings === 'string' && rings.trim()) { try { rings = JSON.parse(rings); } catch { fail(400, 'The roof planes could not be read. Draw them again, or type the size and slope.'); } }
    const drawn = Array.isArray(rings) && rings.length > 0;
    // A traced measure supersedes the auto building totals — the manual page is the fallback for
    // exactly that. A typed footprint on a buildings estimate still goes through the buildings edit.
    if (!drawn && row.results && jsonOf(row.results)?.buildings) fail(409, 'Adjust each building on the estimate instead.');
    let resultsOverride = row.results;
    if (drawn) {
      // A ring entry is a plain [lng, lat] ring (it takes the picked band's rise) or { ring, pitch }
      // from the trace tool, where each plane carries its own pitch like a facet drawn in the app.
      const bandPitch = band in BAND_RISE ? BAND_RISE[band] : 0;
      const facets = rings.slice(0, 12).map((entry, i) => {
        const ring = Array.isArray(entry) ? entry : entry && entry.ring;
        const own = entry && !Array.isArray(entry) ? Number(entry.pitch) : NaN;
        const pitch = Number.isFinite(own) && own >= 0 && own <= 24 ? own : bandPitch;
        return { id: `m${i + 1}`, ring, pitch, pitch_source: 'drawn' };
      });
      const made = await measure.createMeasure(scope, { job_id: row.job_id }, db);
      await measure.saveMeasure(scope, { id: made.id, revision: made.revision, facets }, db);
      // The traced planes replace the buildings totals outright, so the review reprices from them.
      await db.run('UPDATE field_estimator_submissions SET results=NULL WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
      resultsOverride = null;
    } else if (String(input.footprint ?? '').trim()) {
      let fp;
      try { fp = roofFromFootprint(Number(String(input.footprint).replace(/,/g, '')), band); } catch (e) { fail(400, e.message); }
      const made = await measure.createMeasure(scope, { job_id: row.job_id }, db);
      await measure.setManualTotals(scope, { id: made.id, revision: made.revision, totals: { area_sqft: fp.area_sqft, pitch: BAND_RISE[band] ?? BAND_RISE.medium } }, db);
    } else fail(400, 'Draw the roof planes, or type the ground-floor area and the slope.');
    return reviewIn(db, est, { ...row, pitch_band: band, results: resultsOverride }, { refresh: true });
  });
}

// The parity tracer's save (owner order, Dec 15): the estimator page runs RankHub's own image tracer
// (public/field-measure-image-estimator.js — the app editor unchanged but for its transport), so Save
// arrives in the tracer's own payload: scale points + a real distance, facets traced in photo pixels,
// edge types by the derived edge id. The photo is the geo aerial (640x640 over the ±80 m square on the
// job pin), so each pixel corner un-rotates and converts through the same overlay inverse the photo is
// drawn with; the scale is validated with the measure lane's own calibrate(). Facets, edges and totals
// are then the measure lane's own recompute, exactly as an in-app image save — and a traced measure
// supersedes the auto buildings totals like the rings path above.
export async function traceSave(est, input) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  return tx(async db => {
    const row = await submissionOf(est, input.request_key, db);
    if (!row.job_id) fail(404, 'Submit the form first.');
    if (row.chosen_at) fail(409, 'A proposal was already requested. Submit a new estimate to change the roof.');
    const job = await db.get('SELECT lat, lng FROM field_jobs WHERE id=? AND workspace_id=?', [row.job_id, scope.workspaceId]);
    const center = job && job.lat != null && job.lng != null ? { lat: Number(job.lat), lng: Number(job.lng) } : null;
    if (!center || !Number.isFinite(center.lat) || !Number.isFinite(center.lng)) fail(409, 'We could not place this property on the aerial photo.');
    measure.calibrate(input.p1, input.p2, input.ref_len, input.ref_unit);
    const list = Array.isArray(input.facets) ? input.facets : [];
    if (!list.length) fail(400, 'Trace at least one roof plane first.');
    if (list.length > measure.MAX_FACETS) fail(400, `At most ${measure.MAX_FACETS} facets per measure`);
    const facets = list.map((f, i) => {
      const px = (Array.isArray(f?.ring_px) ? f.ring_px : []).map((p) => {
        const x = Number(p?.[0]), y = Number(p?.[1]);
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 640 || y > 640) fail(400, `Facet ${i + 1} has a corner off the photo.`);
        return footprints.unrotatePoint(x, y, input.rotation, 640);
      });
      return { id: String(f?.id ?? `f${i + 1}`).slice(0, 40), ring: px.map(([x, y]) => footprints.pointFromOverlay(x / 6.4, y / 6.4, center, 80)), pitch: f?.pitch ?? 0, pitch_source: 'drawn', ...(f?.structure ? { structure: String(f.structure).slice(0, 40) } : {}) };
    });
    const made = await measure.createMeasure(scope, { job_id: row.job_id }, db);
    const saved = await measure.saveMeasure(scope, { id: made.id, revision: made.revision, facets, edges: input.edges }, db);
    await db.run('UPDATE field_estimator_submissions SET results=NULL WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    const out = await reviewIn(db, est, { ...row, results: null }, { refresh: true });
    return { ...out, trace: { measure_id: saved.id, revision: saved.revision, totals: saved.totals } };
  });
}

// ---------- the map editor (owner order, Dec 15: the estimator runs RankHub's MAP measure tool) ----------
// The photo tracer above was the wrong editor: all the tools, but on a frozen aerial snapshot. The
// tool the owner measures with in RankHub is the live map (public/field-measure.js — MapLibre over
// the KyFromAbove tile proxy, TerraDraw facets in native lng/lat). The estimator page runs that same
// editor (public/field-measure-estimator.js — the app file with only its transport changed), so Save
// arrives in the map editor's own payload: lng/lat facets with pitch/structure/flags, edge types by
// derived id, and the map-canvas snapshot the app stores for its PDF. Facets, edges and totals are
// the measure lane's own recompute via saveMeasure, exactly as an in-app map save — and a map measure
// supersedes the auto buildings totals like the traced one. The editor's autosave draft lives in the
// submission's event rows (step 'map_draft', payload column, migration 841): a save clears it, exactly
// as the app's Save clears its draft. LiDAR pitch is the measure lane's own requestPitch on the saved
// measure; the editor polls the status route for the same { extra: { pitch, measure } } shape its page
// answers in the app.
export async function mapSave(est, input) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  return tx(async db => {
    const row = await submissionOf(est, input.request_key, db);
    if (!row.job_id) fail(404, 'Submit the form first.');
    if (row.chosen_at) fail(409, 'A proposal was already requested. Submit a new estimate to change the roof.');
    const job = await db.get('SELECT lat, lng FROM field_jobs WHERE id=? AND workspace_id=?', [row.job_id, scope.workspaceId]);
    if (!job || job.lat == null || job.lng == null || !Number.isFinite(Number(job.lat)) || !Number.isFinite(Number(job.lng))) fail(409, 'We could not place this property on the map.');
    const list = Array.isArray(input.facets) ? input.facets : [];
    if (!list.length) fail(400, 'Draw at least one roof facet first.');
    if (list.length > measure.MAX_FACETS) fail(400, `At most ${measure.MAX_FACETS} facets per measure`);
    const made = await measure.createMeasure(scope, { job_id: row.job_id }, db);
    const saved = await measure.saveMeasure(scope, { id: made.id, revision: made.revision, facets: list, edges: input.edges, aerial: input.aerial }, db);
    await db.run('UPDATE field_estimator_submissions SET results=NULL WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    await db.run("DELETE FROM field_estimator_events WHERE workspace_id=? AND project_id=? AND estimator_id=? AND step='map_draft' AND session_key=?", [est.workspace_id, est.project_id, est.id, row.request_key]);
    const out = await reviewIn(db, est, { ...row, results: null }, { refresh: true });
    return { ...saved, review: out };
  });
}

const MAP_DRAFT_STEP = 'map_draft';
const mapDraftOf = (input) => ({
  facets: (Array.isArray(input?.facets) ? input.facets : []).slice(0, measure.MAX_FACETS),
  edges: (Array.isArray(input?.edges) ? input.edges : []).slice(0, 500),
  settings: input?.settings && typeof input.settings === 'object' ? input.settings : {},
  base_revision: Number(input?.base_revision) || 0,
});

// The map editor's autosave: the working copy, offered back on reload (Restore/Discard in the app;
// here it re-applies on load because a save — the only thing that could make it stale — clears it).
export async function mapDraftSave(est, input) {
  const row = await submissionOf(est, input.request_key);
  const payload = mapDraftOf(input);
  await q('DELETE FROM field_estimator_events WHERE workspace_id=? AND project_id=? AND estimator_id=? AND step=? AND session_key=?', [est.workspace_id, est.project_id, est.id, MAP_DRAFT_STEP, row.request_key]);
  await q('INSERT INTO field_estimator_events (workspace_id, project_id, estimator_id, step, session_key, payload) VALUES (?,?,?,?,?,?)', [est.workspace_id, est.project_id, est.id, MAP_DRAFT_STEP, row.request_key, JSON.stringify(payload)]);
  return { facets: payload.facets.length };
}

export async function mapDraftDiscard(est, input) {
  const row = await submissionOf(est, input.request_key);
  await q('DELETE FROM field_estimator_events WHERE workspace_id=? AND project_id=? AND estimator_id=? AND step=? AND session_key=?', [est.workspace_id, est.project_id, est.id, MAP_DRAFT_STEP, row.request_key]);
  return {};
}

export async function mapDraftFor(est, requestKey) {
  const row = await submissionOf(est, requestKey);
  const found = await one("SELECT payload FROM field_estimator_events WHERE workspace_id=? AND project_id=? AND estimator_id=? AND step=? AND session_key=? ORDER BY id DESC LIMIT 1", [est.workspace_id, est.project_id, est.id, MAP_DRAFT_STEP, row.request_key]);
  const payload = found?.payload ? jsonOf(found.payload) : null;
  if (!payload) return null;
  return { ...mapDraftOf(payload), stale: false };
}

// The newest measure on the lead's job in the shape the map editor adopts, plus its LiDAR pitch
// state — the same pair the app page hands its editor (extra.measure / extra.pitch).
export async function mapCurrent(est, requestKey) {
  const row = await submissionOf(est, requestKey);
  if (!row.job_id) return { measure: null, pitch: null };
  const m = await one('SELECT id, revision, source, status, facets, edges, totals, pitch_job_id, pitch_note FROM field_measures WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY id DESC LIMIT 1', [est.workspace_id, est.project_id, row.job_id]);
  if (!m) return { measure: null, pitch: null };
  const job = m.pitch_job_id ? await one('SELECT state, last_error FROM jobs WHERE workspace_id=? AND id=?', [est.workspace_id, m.pitch_job_id]) : null;
  return {
    measure: { id: Number(m.id), revision: Number(m.revision), source: m.source, status: m.status, facets: jsonOf(m.facets) || [], edges: jsonOf(m.edges) || [], totals: jsonOf(m.totals) || {} },
    pitch: { job_id: m.pitch_job_id == null ? null : Number(m.pitch_job_id), state: job?.state || null, note: m.pitch_note || null, error: job?.last_error || null },
  };
}

// LiDAR pitch for the saved measure: the measure lane's own request (tile coverage, copc and final
// checks are all its own refusals, surfaced as-is). The editor saves before asking, so the newest
// measure on the job is the one being drawn.
export async function mapPitchRequest(est, input) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  const row = await submissionOf(est, input.request_key);
  if (!row.job_id) fail(404, 'Submit the form first.');
  const m = await one('SELECT id FROM field_measures WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY id DESC LIMIT 1', [est.workspace_id, est.project_id, row.job_id]);
  if (!m) fail(409, 'Save the drawing first, then ask for LiDAR pitch.');
  return measure.requestPitch(scope, { id: Number(m.id) });
}

// The job pin for a submission, for the public tile route's bound check. Null when anything is off.
export async function submissionPin(est, requestKey) {
  const row = await submissionOf(est, requestKey).catch(() => null);
  if (!row?.job_id) return null;
  const job = await one('SELECT lat, lng FROM field_jobs WHERE id=? AND workspace_id=?', [row.job_id, est.workspace_id]);
  if (!job || job.lat == null || job.lng == null) return null;
  const lat = Number(job.lat), lng = Number(job.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

// ---------- structures (RX-w7-14, migration 525): the footprints on the lead's property ----------
// The homeowner's step 2: the buildings the footprint source found at the job's pin, drawn over the aerial,
// each with its ground square footage. Cached per property (src/field/footprints.js), so this is a read.
export async function structuresForSubmission(est, requestKey) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  const row = await submissionOf(est, requestKey);
  const empty = { structures: [], source: '', center: null };
  if (!row.job_id) return empty;
  const job = await one('SELECT address, lat, lng FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [row.job_id, scope.workspaceId, scope.projectId]);
  if (!job) return empty;
  let lat = job.lat != null ? Number(job.lat) : null;
  let lng = job.lng != null ? Number(job.lng) : null;
  if ((lat == null || lng == null) && job.address && geocodeEnabled()) {
    try { const hit = await geocodeAddress(String(job.address)); if (hit && PIN_PRECISIONS.includes(hit.precision || 'rooftop')) { lat = Number(hit.lat); lng = Number(hit.lng); } } catch { /* no pin, no structures */ }
  }
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return empty;
  const found = await footprints.footprintsForProperty(scope, { address: job.address || '', lat, lng });
  return {
    structures: found.structures.map((s) => ({ label: s.label, sqft: s.sqft, ring: s.ring, points: footprints.overlayPoints(s.ring, { lat, lng }) })),
    source: found.source, center: { lat, lng }, attribution: footprints.ATTRIBUTION[found.source] || '',
  };
}

// The homeowner picked structures: their outlines become the measure's facets at the picked slope band, the
// same shape as drawn rings, and the review reprices from the measure like any other manual path.
export async function chooseStructures(est, input) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  const labels = (Array.isArray(input.labels) ? input.labels : String(input.labels || '').split(',')).map((s) => String(s).trim().toUpperCase()).filter(Boolean);
  if (!labels.length) fail(400, 'Pick at least one structure.');
  const found = await structuresForSubmission(est, input.request_key);
  const picked = found.structures.filter((s) => labels.includes(s.label));
  if (!picked.length) fail(400, 'Those structures are no longer there. Reload the page and try again.');
  const band = (BANDS[input.pitch_band] || input.pitch_band === 'flat') ? String(input.pitch_band) : 'medium';
  return tx(async (db) => {
    const row = await submissionOf(est, input.request_key, db);
    if (!row.job_id) fail(404, 'Submit the form first.');
    if (row.results && jsonOf(row.results)?.buildings) fail(409, 'Adjust each building on the estimate instead.');
    if (row.chosen_at) fail(409, 'A proposal was already requested. Submit a new estimate to change the roof.');
    const pitch = band in BAND_RISE ? BAND_RISE[band] : 0;
    const facets = picked.map((s, i) => ({ id: `s${i + 1}`, ring: s.ring, pitch, pitch_source: 'drawn' }));
    const made = await measure.createMeasure(scope, { job_id: row.job_id }, db);
    await measure.saveMeasure(scope, { id: made.id, revision: made.revision, facets }, db);
    return reviewIn(db, est, { ...row, pitch_band: band }, { refresh: true });
  });
}

const R = 6378137;
// The still-image twin of the measure proxy's exportUrl (src/routes/measure.js): the same source table
// (src/field/imagery-sources.js), the same quality + sharpening when the source asks for it, at the
// estimator's 640x640 framing instead of a 256px tile.
const AERIAL_SHARPEN_RULE = JSON.stringify({ rasterFunction: 'Convolution', rasterFunctionArguments: { Type: 13 } });
function aerialExportUrl(bbox, source) {
  const extra = source.sharpen ? `&compressionQuality=90&renderingRule=${encodeURIComponent(AERIAL_SHARPEN_RULE)}` : '';
  return `${source.exportImage}?bbox=${bbox.map((n) => n.toFixed(3)).join(',')}&bboxSR=3857&imageSR=3857&size=640,640&format=jpg${extra}&f=image`;
}
// Slippy tile holding a point, for sources upstreamUrl serves from a tile cache (Ohio).
const tileOf = (lng, lat, z) => {
  const n = 2 ** z;
  const rad = lat * Math.PI / 180;
  return { z, x: Math.floor((lng + 180) / 360 * n), y: Math.floor((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n) };
};
// [estimator-aerial] diagnostics (v2, Dec 15, 2026): v1's fix deployed but production still 404'd and
// every bail below was silent, so the failure could not be diagnosed from outside. Each bail now logs
// one line — job id and a stable reason only, never the address. Grep the app log for '[estimator-aerial]'.
const aerialLog = (jobId, reason) => { try { console.error(`[estimator-aerial] job ${jobId == null ? 'unknown' : jobId}: ${reason}`); } catch { /* logging never breaks the photo */ } };
const aerialErrText = (e) => String((e && e.message) || e || 'error').replace(/\s+/g, ' ').slice(0, 80);
// The measure tile proxy's request shape (src/routes/measure.js): same User-Agent string, an image
// Accept header, and its 15 s default timeout — the estimator's old 8 s timeout with a bare UA was the
// one place in the app that asked KyFromAbove differently from the measure lane that renders fine.
const AERIAL_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) RankHub/1.0 (+https://ops.example.com)'; // src/routes/measure.js USER_AGENT
const AERIAL_FETCH_TIMEOUT_MS = 15000; // createImageryProxy's timeoutMs default in src/routes/measure.js
export async function aerialJpeg(est, requestKey) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  const row = await submissionOf(est, requestKey);
  const job = row.job_id ? await one('SELECT address, lat, lng FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [row.job_id, scope.workspaceId, scope.projectId]) : null;
  if (!job) { aerialLog(row.job_id, 'no_job'); return null; }
  const jobId = row.job_id;
  let lat = job.lat != null ? Number(job.lat) : null;
  let lng = job.lng != null ? Number(job.lng) : null;
  if ((lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) && job.address && geocodeEnabled()) {
    // Same on-demand geocode as structuresForSubmission: the photo must not 404 just because the
    // submission never stored a pin. A found STRICT pin is persisted on the job, as the measure lane leaves it.
    let hit = null;
    try { hit = await geocodeAddress(String(job.address)); } catch { hit = null; }
    if (hit && !hit.broad && Number.isFinite(Number(hit.lat)) && Number.isFinite(Number(hit.lng))) {
      if (PIN_PRECISIONS.includes(hit.precision || 'rooftop')) {
        lat = Number(hit.lat); lng = Number(hit.lng);
        try { await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=? AND workspace_id=? AND project_id=?', [lat, lng, jobId, scope.workspaceId, scope.projectId]); } catch { /* the photo still serves */ }
      } else {
        // PHOTO-ONLY relaxation (v2): the strict precision gate still governs pricing, measure and
        // structures, but a photo centered on an approximate pin beats a broken image on the
        // homeowner's page. The approximate pin is used for this photo only — never persisted,
        // never seen by any other caller. A 'broad' hit (a state/county center) is not even
        // approximate for a rooftop photo and still counts as no pin.
        lat = Number(hit.lat); lng = Number(hit.lng);
        aerialLog(jobId, 'pin_approximate_only');
      }
    }
  }
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) { aerialLog(jobId, 'no_pin_strict'); return null; }
  const source = sourceFor(lng, lat);
  if (!source) { aerialLog(jobId, 'no_source'); return null; } // no public imagery covers this point (Kentucky and Ohio only)
  const x = R * lng * Math.PI / 180; const y = R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  const pad = 80;
  const bbox = [x - pad, y - pad, x + pad, y + pad];
  const url = upstreamUrl(source, tileOf(lng, lat, 18), bbox, aerialExportUrl);
  let res;
  try {
    res = await estimatorDeps.fetch(url, { signal: AbortSignal.timeout(AERIAL_FETCH_TIMEOUT_MS), headers: { 'User-Agent': AERIAL_USER_AGENT, Accept: 'image/jpeg, image/png' } });
  } catch (e) { aerialLog(jobId, `upstream_throw_${aerialErrText(e)}`); return null; }
  if (!res.ok) { aerialLog(jobId, `upstream_status_${res.status}`); return null; }
  let buf;
  try { buf = Buffer.from(await res.arrayBuffer()); } catch (e) { aerialLog(jobId, `upstream_throw_${aerialErrText(e)}`); return null; }
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) { aerialLog(jobId, 'bad_content_type'); return null; }
  return buf;
}

// The homeowner's submission. The lead is always captured; the range is added only when decide() allows. The workspace and
// project come from the link's row, never from the request. Replaying a request_key returns the first answer.
export async function submitEstimate(est, input, { geocode = true, geocoder, landing = null } = {}) {
  if (!input || typeof input !== 'object') fail(400, 'Invalid submission');
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Reload this page and try again.');
  if (input.website) return { received: true, price: null, locked_reason: null }; // honeypot: store nothing
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  const name = str(input.name, { max: 160, min: 1, label: 'Name' });
  const email = emailOf(input.email);
  if (!email) fail(400, 'Email is required');
  const phone = str(input.phone, { max: 40, label: 'Phone' });
  const flow = est.flow || flowOf({});
  let contactRules; let typedAnswers; let structures; let footprint = null;
  try {
    contactRules = checkContact({ phone, requirePhone: flow.require_phone, termsUrl: flow.terms_url, terms: input.terms, smsOn: flow.sms_consent_on, sms: input.sms });
    typedAnswers = readAnswers(flow.question_set, input);
    structures = readStructures(input);
  } catch (e) { fail(400, e.message); }
  if (flow.typed_footprint && String(input.footprint ?? '').trim()) { footprint = Number(String(input.footprint).replace(/,/g, '')); if (!Number.isFinite(footprint)) fail(400, 'Type the ground-floor area as a number of square feet.'); }
  const address = str(input.address, { max: 255, min: 6, label: 'Address' });
  const material = MATERIALS[input.material] ? String(input.material) : '';
  const ownerMats = !!(est.materials && est.materials.length);
  const flatPriced = ownerMats && (est.materials || []).some((m) => m.flat_low_cents != null && m.flat_high_cents != null);
  const usable = (pitch) => Object.hasOwn(BANDS, pitch) || ((ownerMats || flatPriced) && pitch === 'flat');
  const fromStructure = structures.map((s) => s.pitch).find((p) => p && usable(p) && !(p === 'flat' && !flatPriced)) || '';
  const bandIn = usable(input.pitch_band) ? String(input.pitch_band) : fromStructure;
  if (footprint == null && flow.typed_footprint) {
    const sized = structures.find((s) => s.footprint && s.pitch && s.pitch === bandIn);
    if (sized) footprint = sized.footprint;
  }
  const stories = storiesOf(input.stories);
  const answers = est.questions.map((label, i) => [label, str(input[`q_${i}`], { max: 500, label: 'Answer' })]).filter(([, a]) => a);
  const payload = { name, email, phone, address, material, bandIn, stories, answers, typedAnswers, footprint, structures, terms: !!contactRules.terms_at, sms: contactRules.sms_consent };
  const hash = computeCurrentEstimateHash(payload);
  const replay = (receipt) => {
    if (!matchesPriorEstimateHash(receipt.payload_hash, payload)) fail(409, 'This submission key was already used');
    return publicResult(receipt);
  };
  const prior = await one('SELECT * FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND estimator_id=? AND request_key=?', [est.workspace_id, est.project_id, est.id, input.request_key]);
  if (prior) return replay(prior);

  // The price decision happens before the lead transaction (the geocoder is a network call).
  const gate = await gatePasses(est.workspace_id);
  let decision; let band = bandIn; let results = null; let roofSqft = null; let roofSource = null; let lookedPin = null;
  if (structures.length > 1) {
    ({decision, results, roofSqft, roofSource, band} = priceBuildings(est, structures, stories, gate));
  } else if (!gate) decision = { show: false, reason: 'gate' };
  else if (ownerMats) {
    // Migration 328: the owner's own materials. The same three gates, then one card per material priced for the slope.
    const found = await roofLookup(scope, address, { geocode, geocoder });
    lookedPin = found.pin;
    let area = found.area; roofSource = found.area ? 'measure' : null;
    if (!band && area) band = bandOfTotals(area.totals) || '';
    if (!area && flow.typed_footprint && footprint != null && band) {
      try { const f = roofFromFootprint(footprint, band); area = { area_sqft: f.area_sqft }; roofSource = 'typed'; } catch (e) { fail(400, e.message); }
    }
    if (!band) decision = { show: false, reason: 'no_choice' };
    else if (!area) decision = { show: false, reason: 'no_area' };
    else {
      const cards = buildCards({ materials: est.materials, areaSqft: area.area_sqft, band, stories, rangeLowerPct: flow.range_lower_pct, rangeUpperPct: flow.range_upper_pct, rounding: flow.rounding,
        financing: { on: flow.financing_on, months: flow.financing_months, apr_bp: flow.financing_apr_bp } });
      if (!cards.length) decision = { show: false, reason: 'no_price' };
      else {
        roofSqft = Math.round(area.area_sqft);
        results = { cards, roof: roofNumbers({ area_sqft: area.area_sqft, band, source: roofSource }), financing_url: flow.financing_on ? flow.financing_url : '', financing: financingDetails(flow) };
        decision = { show: true, range: { low_cents: Math.min(...cards.map((c) => c.low_cents)), high_cents: Math.max(...cards.map((c) => c.high_cents)) } };
      }
    }
  } else {
    const found = await roofLookup(scope, address, { geocode, geocoder });
    lookedPin = found.pin;
    const area = found.area;
    if (!band && area) band = bandOfTotals(area.totals) || '';
    const price = material && band ? await one('SELECT low_cents_per_sq, high_cents_per_sq FROM field_estimator_prices WHERE workspace_id=? AND project_id=? AND material=? AND pitch_band=?', [est.workspace_id, est.project_id, material, band]) : null;
    decision = decide({ gate, price, area, material, band });
  }

  const pipelineId = await ensurePipeline(scope);
  const run = () => tx(async (db) => {
    const again = await db.get('SELECT * FROM field_estimator_submissions WHERE workspace_id=? AND project_id=? AND estimator_id=? AND request_key=? FOR UPDATE', [scope.workspaceId, scope.projectId, est.id, input.request_key]);
    if (again) return { row: again, replay: true };
    const contact = await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND email=? FOR UPDATE', [scope.projectId, email]) // existing fields are never overwritten
      || await createContact(db, scope, { name, email, phone, source: LEAD_SOURCE });
    const stage = await db.get('SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id LIMIT 1', [scope.workspaceId, pipelineId]);
    if (!stage) fail(503, 'This page is not ready yet.');
    const deal = await createOpportunity(db, scope, { contact_id: contact.id, stage_id: stage.id, title: `Instant estimate: ${name}`.slice(0, 160) });
    const task = await createTask(db, scope, { contact_id: contact.id, title: `Follow up: instant estimate for ${name}`.slice(0, 160), due_at: new Date(Date.now() + 86400000).toISOString() });
    const structureLines = structures.map((s) => {
      const slope = s.pitch ? (BAND_LABEL[s.pitch] || s.pitch) : 'pitch not sure';
      const flatNote = s.pitch === 'flat' && !flatPriced ? ' (not offered)' : '';
      let areaNote = '';
      if (s.footprint && s.pitch) { const factor = Math.round(pitchFactor(BAND_RISE[s.pitch]) * 1000) / 1000; areaNote = `, floor ${s.footprint} sq ft × ${factor}`; }
      return `${s.name}: ${slope}${flatNote}${areaNote}`;
    });
    const lines = [`Instant estimator request from "${est.name}".`, `Address: ${address}`, material ? `Material: ${MATERIALS[material]}` : 'Material: not sure', bandIn ? `Slope: ${BANDS[bandIn] || BAND_LABEL[bandIn] || bandIn}` : 'Slope: not sure', stories ? `Stories: ${storiesLabel(stories)}` : '', ...structureLines, ...answers.map(([l, a]) => `${l} ${a}`), ...typedAnswers.map((a) => `${a.label} ${a.answer}`), contactRules.sms_consent ? 'The homeowner agreed to be texted.' : '', decision.show ? 'A price range was shown to the homeowner.' : 'No price was shown; the homeowner was told we will contact them.'].filter(Boolean);
    await insertNote(db, scope, contact.id, lines.join('\n').slice(0, 4000), { note_type: 'general', contactName: contact.name });
    await db.run('INSERT IGNORE INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, LEAD_SOURCE]);
    const r = await db.run('INSERT INTO field_estimator_submissions (estimator_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, material, pitch_band, shown_low_cents, shown_high_cents, locked_reason, results, roof_sqft, roof_source, sms_consent, terms_at, stories) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [est.id, scope.workspaceId, scope.projectId, input.request_key, hash, contact.id, deal.id, material, band, decision.show ? decision.range.low_cents : null, decision.show ? decision.range.high_cents : null, decision.show ? null : decision.reason,
        results ? JSON.stringify(results) : null, roofSqft, roofSource, contactRules.sms_consent, contactRules.terms_at, stories]);
    await activity(db, scope, 'estimator.submitted', r.insertId, est.name);
    return { row: await db.get('SELECT * FROM field_estimator_submissions WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, scope.workspaceId, scope.projectId]), contact, deal, task, lines };
  });
  let out;
  try { out = await run(); } catch (e) { if (e.code === 'ER_DUP_ENTRY') out = await run(); else throw e; }
  if (out.replay) return replay(out.row);
  if (out.task) await scheduleFollowup({ workspaceId: scope.workspaceId, taskId: out.task.id, dueAt: out.task.due_at }).catch(() => {});
  // The job card is best effort: the lead is already safe, so a list that refuses the lead source never loses it.
  let leadJobId = null;
  try {
    const jobInput = { contact_id: out.contact.id, opportunity_id: out.deal.id, address, lead_source: LEAD_SOURCE, description: out.lines.slice(0, 8).join('\n').slice(0, 5000), source: 'app', creation_source: 'instant_estimator' };
    // The looked-up pin belongs on the job whenever the lookup produced one: the map, the measure lane
    // and the estimator's own aerial photo all read it. It used to be stored only in the no_area +
    // auto-measure branch, which left every typed-footprint lead pin-less and its aerial photo a 404.
    if (lookedPin) { jobInput.lat = lookedPin.lat; jobInput.lng = lookedPin.lng; }
    const job = await createJobTx(scope, jobInput);
    leadJobId = job.id;
    await q('UPDATE field_estimator_submissions SET job_id=? WHERE id=? AND workspace_id=? AND project_id=?', [job.id, out.row.id, scope.workspaceId, scope.projectId]);
    await maybeAutoMeasure({ scope, est, flow, job, decision, contactId: out.contact.id, submissionId: out.row.id });
  } catch { /* the deal and contact exist; the owner can make the job from the deal */ }
  try { await estimatorDeps.pushLead({ email, name, phone, address }); } catch { /* the RankHub lead is already saved */ }
  // Lead Tracking (migration 530): one measured lead per submission, its source classified from the
  // landing context the route passed in (UTM / referring site) and its town from the address.
  // captureLead is best-effort by contract: it no-ops while CRM_LEAD_TRACKING is off, never throws,
  // and the submission ref makes a replay count once — so this can never cost the estimate.
  await captureLead(scope, { ...classifySource(landing || {}), town: classifyTown(address), channel: 'form', contactId: out.contact.id, opportunityId: out.deal.id, jobId: leadJobId, refType: 'estimator_submission', refId: out.row.id });
  await logEvent(est, 'results', input.request_key);
  for (const a of typedAnswers) await logEvent(est, `q:${a.key}`, input.request_key);
  return publicResult(out.row);
}

// "Request a free proposal" on a results card (migration 328). The homeowner holds only the request_key their page carried, so a
// stranger cannot name someone else's submission. The choice must be one of the cards that were actually shown. The owner gets a
// note on the contact and a task; nothing is sent to the homeowner from here.
export async function chooseMaterial(est, input) {
  if (!input || !UUID.test(String(input.request_key || ''))) fail(400, 'Reload this page and try again.');
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  const result = await tx(async (db) => {
    const sub = await submissionOf(est, input.request_key, db);
    if (sub.chosen_at) return { requested: true, material: sub.chosen_material, again: true };
    const snapshot = sub.results ? jsonOf(sub.results) : null;
    // Initial unversioned requests from older embeds remain valid only until the first revision.
    if (snapshot?.building_version && String(input.building_version ?? 1) !== String(snapshot.building_version)) fail(409, 'Review the updated building totals before choosing a roof.');
    const shown = snapshot?.cards || [];
    const catalog = shown.length ? shown.map((card) => card.name)
      : est.materials?.length ? est.materials.map((material) => material.name) : Object.values(MATERIALS);
    const name = String(input.material ?? input.material_choice ?? '').slice(0, 80);
    if (!catalog.includes(name)) fail(400, 'Pick one of the roofs shown on your estimate.');
    await db.run('UPDATE field_estimator_submissions SET chosen_material=?, chosen_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [name, sub.id, scope.workspaceId, scope.projectId]);
    const contact = await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [sub.contact_id, scope.workspaceId, scope.projectId]);
    if (contact) {
      await insertNote(db, scope, contact.id, `The homeowner asked for a free proposal for: ${name}.`, { note_type: 'general', contactName: contact.name });
      await createTask(db, scope, { contact_id: contact.id, title: `Send proposal: ${name} (instant estimator)`.slice(0, 160), due_at: new Date(Date.now() + 86400000).toISOString() });
    }
    return { requested: true, material: name };
  });
  if (!result.again) await logEvent(est, 'proposal', input.request_key);
  return result;
}

// The third way to measure: the homeowner asks a person to do it. One CRM task on the lead's contact
// (the owner's work queue) plus a note, recorded once — the estimator event row is the guard, written
// in the same transaction, so a double tap or a replay never creates a second task.
export async function requestHumanMeasure(est, input) {
  if (!input || !UUID.test(String(input.request_key || ''))) fail(400, 'Reload this page and try again.');
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  return tx(async (db) => {
    const sub = await submissionOf(est, input.request_key, db);
    const prior = await db.get("SELECT id FROM field_estimator_events WHERE workspace_id=? AND project_id=? AND estimator_id=? AND session_key=? AND step='measure_request' LIMIT 1", [est.workspace_id, est.project_id, est.id, String(input.request_key)]);
    if (prior) return { requested: true, again: true };
    await db.run('INSERT INTO field_estimator_events (workspace_id, project_id, estimator_id, step, session_key) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, est.id, 'measure_request', String(input.request_key)]);
    const contact = sub.contact_id ? await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [sub.contact_id, scope.workspaceId, scope.projectId]) : null;
    if (contact) {
      await insertNote(db, scope, contact.id, 'The homeowner asked us to measure the roof in person (instant estimator).', { note_type: 'general', contactName: contact.name });
      await createTask(db, scope, { contact_id: contact.id, title: 'Measure this roof: homeowner asked for a person (instant estimator)'.slice(0, 160), due_at: new Date(Date.now() + 86400000).toISOString() });
    }
    return { requested: true };
  });
}

// Correct the dimensions on the original lead. Never silently drop a structure, replace
// the itemized total with a single measure, or change a requested proposal.
export async function reviseBuildings(est, input) {
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id, userId: null };
  return tx(async db => {
    const row = await submissionOf(est, input.request_key, db);
    const saved = row.results ? jsonOf(row.results) : null;
    if (row.chosen_at || !saved?.buildings || !est.flow?.typed_footprint || !est.materials?.length) fail(409, 'This estimate cannot be revised. Start a new estimate.');
    if (String(input.building_version) !== String(saved.building_version)) fail(409, 'The building totals changed. Review the current estimate.');
    let structures;
    try { structures = readStructures(input); } catch (e) { fail(400, e.message); }
    if (structures.length !== saved.buildings.length || structures.some((b, i) => b.name !== saved.buildings[i].name || !b.pitch || !b.footprint))
      fail(400, 'Enter a pitch and floor area for each existing building.');
    const stories = storiesOf(input.stories);
    const verified = await db.get("SELECT COUNT(*) n FROM field_measures WHERE workspace_id=? AND accuracy='verified'", [scope.workspaceId]);
    const priced = priceBuildings(est, structures, stories, verified.n >= GATE_REQUIRED, saved.building_version + 1);
    const { decision, results, band, roofSqft, roofSource } = priced;
    await db.run(`UPDATE field_estimator_submissions SET shown_low_cents=?,shown_high_cents=?,locked_reason=?,roof_sqft=?,roof_source=?,
      results=?,pitch_band=?,stories=? WHERE id=? AND workspace_id=? AND project_id=?`, [
      decision.range?.low_cents ?? null, decision.range?.high_cents ?? null, decision.reason || null, roofSqft, roofSource, JSON.stringify(results),
      band, stories, row.id, scope.workspaceId, scope.projectId]);
    const contact = await db.get('SELECT id,name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id=? AND deleted_at IS NULL', [scope.workspaceId, scope.projectId, row.contact_id]);
    if (contact) {
      const note = ['Homeowner updated the building estimates.', storiesLabel(stories), ...results.buildings.map(b => b.name + ' · ' + b.footprint + ' sq ft floor · ' + b.label + ' · ' + b.sqft + ' sq ft roof')].join('\n');
      await insertNote(db, scope, contact.id, note, { note_type: 'general', contactName: contact.name });
    }
    await activity(db, scope, 'estimator.revised', row.id, est.name);
    return publicResult(await submissionOf(est, input.request_key, db));
  });
}
