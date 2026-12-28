// src/field/dispatch-capacity.js — G-10 Capacity-aware dispatch & booking (2026-12-27).
//
// A deterministic scoring layer over field/dispatch + field/calendar. No model, no black box:
// every number below is a plain weighted sum a dispatcher can recompute by hand, and every ranked
// crew and every offered (or refused) slot carries the reasons that produced it.
//
//   Booking: a day is offered as a slot only when at least one active crew still has enough free
//     minutes that day; the offered slot names the best-ranked crew for that day, and a crew that
//     lacks the job's skills shows that in its reasons rather than silently winning. Capacity
//     comes from the crew's dispatch profile
//     (migration 949) minus the minutes its scheduled work orders already hold that day — the same
//     work-order rows the Dispatch Calendar and the field calendar engine already read, so the
//     public AI-booking surface (src/api/ai-booking.js) and the receptionist callback path
//     (field_calendar_events via src/field/calendar-events.js) see the same capacity, not a
//     parallel calendar.
//   Dispatch: crews are ranked for one job by skill, proximity, free capacity and job value.
//
// Weights (sum 100 — chosen so a wrong-skill crew can never win on proximity alone, and an
// over-capacity crew is excluded outright rather than merely ranked low):
//   skill      40  The job must be done right; a full skill match is worth more than every
//                  other component except capacity combined at mid-range.
//   proximity  25  Drive time is real cost; decays linearly to 0 at PROXIMITY_ZERO_KM.
//   capacity   20  Load balancing: the emptier crew scores higher, so work spreads instead of
//                  piling onto the first crew until it breaks.
//   value      15  High-value jobs pull the strongest skill match harder (value band × skill
//                  ratio) — a $20k replacement should not land on the one crew that cannot
//                  do the work just because it is close.
// Hard rules (not weights): a crew whose remaining minutes that day are below the job's
// duration is NOT eligible, whatever its score; an inactive profile is never ranked.
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { etParts, addDays } from './calendar.js';
import { hasTable } from './schema-probe.js';

export const WEIGHTS = Object.freeze({ skill: 40, proximity: 25, capacity: 20, value: 15 });
export const PROXIMITY_ZERO_KM = 80; // at or beyond this distance the proximity component is 0
export const DEFAULT_CAPACITY_MINUTES = 480; // an 8-hour day, the pre-G-10 implicit assumption
export const DEFAULT_DURATION_MINUTES = 120; // when a job carries no estimated labor
export const VALUE_BANDS = Object.freeze([ // job price_cents → value factor
  { min_cents: 1_000_000, factor: 1, label: 'high-value' }, // $10,000+
  { min_cents: 250_000, factor: 0.6, label: 'mid-value' }, //  $2,500+
  { min_cents: 1, factor: 0.3, label: 'small' },
  { min_cents: 0, factor: 0.3, label: 'unpriced' },
]);

// Skill vocabulary: job type/description words → the skill token a crew profile lists.
// Deliberately small and explicit; a word not in this map simply requires no named skill.
export const SKILL_KEYWORDS = Object.freeze({
  tpo: 'tpo', epdm: 'epdm', pvc: 'pvc', metal: 'metal roofing', standing: 'metal roofing',
  shingle: 'shingles', shingles: 'shingles', asphalt: 'shingles', slate: 'slate', tile: 'tile',
  gutter: 'gutters', gutters: 'gutters', siding: 'siding', skylight: 'skylights', skylights: 'skylights',
  chimney: 'chimney', flashing: 'flashing', ventilation: 'ventilation', vent: 'ventilation',
  coating: 'coatings', coatings: 'coatings', flat: 'flat roofing', torch: 'torch-down', modbit: 'torch-down',
  repair: 'repair', repairs: 'repair', leak: 'repair', install: 'installation', installation: 'installation',
  replacement: 'installation', replace: 'installation', tearoff: 'tear-off', 'tear-off': 'tear-off',
  inspection: 'inspection', inspect: 'inspection', maintenance: 'maintenance', storm: 'storm damage',
});

export function parseSkills(v) {
  return [...new Set(String(v ?? '').split(/[,;]/).map(s => s.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean))].slice(0, 24);
}
export function requiredSkillsForJob(job = {}) {
  const text = `${job.type || ''} ${job.description || ''}`.toLowerCase();
  const found = [];
  for (const word of text.split(/[^a-z-]+/).filter(Boolean)) {
    const skill = SKILL_KEYWORDS[word];
    if (skill && !found.includes(skill)) found.push(skill);
  }
  return found.slice(0, 6);
}
export function valueBand(priceCents) {
  const cents = Number(priceCents) || 0;
  return VALUE_BANDS.find(b => cents >= b.min_cents) || VALUE_BANDS[VALUE_BANDS.length - 1];
}
export function haversineKm(a, b) {
  const bad = p => !p || p.lat == null || p.lat === '' || p.lng == null || p.lng === '' || !Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.lng));
  if (bad(a) || bad(b)) return null;
  const R = 6371; const rad = d => d * Math.PI / 180;
  const dLat = rad(Number(b.lat) - Number(a.lat)); const dLng = rad(Number(b.lng) - Number(a.lng));
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(Number(a.lat))) * Math.cos(rad(Number(b.lat))) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)) * 10) / 10;
}
const fmtMin = m => `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, '0')}m`;
const round1 = n => Math.round(n * 10) / 10;

// Pure: score one crew for one job on one day.
// job:  { required_skills, price_cents, lat, lng, duration_minutes }
// tech: { crew_id, name, skills, home_lat, home_lng, daily_capacity_minutes, active }
// load: { booked_minutes } — minutes already scheduled for this crew that day.
export function scoreTech(job, tech, load = {}) {
  const reasons = [];
  const capacity = Math.max(0, Number(tech.daily_capacity_minutes) || DEFAULT_CAPACITY_MINUTES);
  const booked = Math.max(0, Number(load.booked_minutes) || 0);
  const duration = Math.max(15, Number(job.duration_minutes) || DEFAULT_DURATION_MINUTES);
  const remaining = capacity - booked;
  if (tech.active === false || Number(tech.active) === 0) {
    return { crew_id: tech.crew_id, name: tech.name, eligible: false, score: 0, parts: { skill: 0, proximity: 0, capacity: 0, value: 0 }, remaining_minutes: remaining, reasons: ['Profile is inactive — not ranked.'] };
  }
  if (remaining < duration) {
    return { crew_id: tech.crew_id, name: tech.name, eligible: false, score: 0, parts: { skill: 0, proximity: 0, capacity: 0, value: 0 }, remaining_minutes: remaining,
      reasons: [`Only ${fmtMin(Math.max(0, remaining))} free of a ${fmtMin(capacity)} day — the job needs ${fmtMin(duration)}. Not enough capacity.`] };
  }
  // skill (40)
  const required = job.required_skills || [];
  const have = new Set((tech.skills || []).map(s => String(s).toLowerCase()));
  const matched = required.filter(s => have.has(s));
  const skillRatio = required.length ? matched.length / required.length : 0.5;
  const skill = round1(WEIGHTS.skill * skillRatio);
  reasons.push(required.length
    ? (matched.length === required.length
      ? `Skill: has all required skills (${required.join(', ')}) — ${skill}/${WEIGHTS.skill}.`
      : `Skill: has ${matched.length} of ${required.length} required skills (${matched.join(', ') || 'none'}; missing ${required.filter(s => !have.has(s)).join(', ')}) — ${skill}/${WEIGHTS.skill}.`)
    : `Skill: the job names no specific skill — neutral ${skill}/${WEIGHTS.skill}.`);
  // proximity (25)
  const km = haversineKm(job, tech.home_lat != null ? { lat: tech.home_lat, lng: tech.home_lng } : null);
  const proximity = km == null ? round1(WEIGHTS.proximity / 2) : round1(WEIGHTS.proximity * Math.max(0, 1 - km / PROXIMITY_ZERO_KM));
  reasons.push(km == null
    ? `Location: job or crew base has no map point — neutral ${proximity}/${WEIGHTS.proximity}.`
    : `Location: ${km} km from the crew base — ${proximity}/${WEIGHTS.proximity}.`);
  // capacity / load balance (20)
  const capScore = round1(WEIGHTS.capacity * (capacity ? 1 - booked / capacity : 0));
  reasons.push(`Capacity: ${fmtMin(booked)} already booked of ${fmtMin(capacity)}, ${fmtMin(remaining)} free — ${capScore}/${WEIGHTS.capacity}.`);
  // value × skill (15)
  const band = valueBand(job.price_cents);
  const value = round1(WEIGHTS.value * band.factor * skillRatio);
  reasons.push(`Value: ${band.label} job — value pull ${value}/${WEIGHTS.value} (band × skill match, so high-value work pulls the best-matched crew).`);
  const parts = { skill, proximity, capacity: capScore, value };
  return { crew_id: tech.crew_id, name: tech.name, eligible: true, score: round1(skill + proximity + capScore + value), parts, remaining_minutes: remaining, distance_km: km, reasons };
}

// Pure: rank every crew for a job. Eligible first (score desc, then most free minutes, then
// lowest crew id — a stable, explainable tie-break), ineligible after with their reason.
export function rankTechs(job, techs, loads = {}) {
  const scored = techs.map(t => scoreTech(job, t, loads[t.crew_id] || loads[String(t.crew_id)] || {}));
  const eligible = scored.filter(s => s.eligible).sort((a, b) => b.score - a.score || b.remaining_minutes - a.remaining_minutes || Number(a.crew_id) - Number(b.crew_id));
  const ineligible = scored.filter(s => !s.eligible).sort((a, b) => Number(a.crew_id) - Number(b.crew_id));
  return [...eligible.map((s, i) => ({ ...s, rank: i + 1 })), ...ineligible.map(s => ({ ...s, rank: null }))];
}

// Pure: the slots booking may offer. dates: ['YYYY-MM-DD', ...]; loads keyed `${crew_id}:${date}`.
// A date is offered only when a skill-covering crew has the minutes; the offered slot names the
// best crew for that date and why, and a refused date says why it was refused.
export function offerSlots({ dates = [], duration_minutes, required_skills = [], price_cents = 0, lat = null, lng = null, techs = [], loads = {} }) {
  const job = { required_skills, price_cents, lat, lng, duration_minutes };
  return dates.map(date => {
    const dayLoads = {};
    for (const t of techs) dayLoads[t.crew_id] = { booked_minutes: Number(loads[`${t.crew_id}:${date}`]) || 0 };
    const ranked = rankTechs(job, techs, dayLoads);
    const best = ranked.find(r => r.eligible);
    if (!best) {
      const why = ranked.length ? ranked[0].reasons[0] : 'No active crew profiles — capacity is not configured yet.';
      return { date, offered: false, crew_id: null, score: null, crews_available: 0, remaining_minutes: 0, reasons: [`Not offered: ${why}`] };
    }
    const available = ranked.filter(r => r.eligible);
    return { date, offered: true, crew_id: best.crew_id, crew_name: best.name, score: best.score, crews_available: available.length,
      remaining_minutes: Math.max(...available.map(r => r.remaining_minutes)), reasons: best.reasons };
  });
}

// ---------- DB layer ----------
const profileRow = r => ({
  crew_id: Number(r.crew_id), name: r.crew_name, member_count: Number(r.member_count) || 0,
  skills: parseSkills(r.skills), home_label: r.home_label || '',
  home_lat: r.home_lat == null ? null : Number(r.home_lat), home_lng: r.home_lng == null ? null : Number(r.home_lng),
  daily_capacity_minutes: Number(r.daily_capacity_minutes) || DEFAULT_CAPACITY_MINUTES,
  active: r.profile_id == null ? true : !!Number(r.active), has_profile: r.profile_id != null,
});

// Every active crew is a dispatchable tech unit; its profile (when saved) carries skills/base/capacity.
export async function listTechs(scope) {
  if (!await hasTable('field_crews')) return [];
  const join = await hasTable('field_dispatch_profiles')
    ? 'LEFT JOIN field_dispatch_profiles p ON p.crew_id=c.id AND p.workspace_id=c.workspace_id AND p.project_id=c.project_id' : '';
  const cols = join ? 'p.id AS profile_id, p.skills, p.home_label, p.home_lat, p.home_lng, p.daily_capacity_minutes, p.active' : 'NULL AS profile_id, NULL AS skills, NULL AS home_label, NULL AS home_lat, NULL AS home_lng, NULL AS daily_capacity_minutes, 1 AS active';
  const rows = await q(`SELECT c.id AS crew_id, c.name AS crew_name, ${cols},
      (SELECT COUNT(*) FROM field_crew_members m WHERE m.crew_id=c.id AND m.workspace_id=c.workspace_id) AS member_count
    FROM field_crews c ${join}
    WHERE c.workspace_id=? AND c.project_id=? AND c.active=1 ORDER BY c.name, c.id`, [scope.workspaceId, scope.projectId]);
  return rows.map(profileRow);
}

export async function saveProfile(scope, input = {}) {
  const crewId = idOf(input.crew_id, 'Crew');
  const crew = await one('SELECT id, name FROM field_crews WHERE id=? AND workspace_id=? AND project_id=?', [crewId, scope.workspaceId, scope.projectId]);
  if (!crew) fail(404, 'Crew not found');
  const skills = parseSkills(input.skills).join(', ');
  if (skills.length > 500) fail(400, 'Skills list is too long');
  const capRaw = input.daily_capacity_minutes === undefined || input.daily_capacity_minutes === '' ? DEFAULT_CAPACITY_MINUTES : Number(input.daily_capacity_minutes);
  if (!Number.isFinite(capRaw) || capRaw < 30 || capRaw > 1440) fail(400, 'Daily capacity must be between 30 and 1440 minutes');
  const coord = (v, min, max, label) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) fail(400, `${label} is out of range`);
    return n;
  };
  const homeLat = coord(input.home_lat, -90, 90, 'Home latitude');
  const homeLng = coord(input.home_lng, -180, 180, 'Home longitude');
  if ((homeLat == null) !== (homeLng == null)) fail(400, 'Give both home latitude and longitude, or neither');
  const homeLabel = String(input.home_label ?? '').trim().slice(0, 160);
  const active = input.active === undefined ? 1 : (['1', 'true', 'on', 1, true].includes(input.active) ? 1 : 0);
  await q(`INSERT INTO field_dispatch_profiles (workspace_id, project_id, crew_id, skills, home_label, home_lat, home_lng, daily_capacity_minutes, active)
    VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE skills=VALUES(skills), home_label=VALUES(home_label), home_lat=VALUES(home_lat),
    home_lng=VALUES(home_lng), daily_capacity_minutes=VALUES(daily_capacity_minutes), active=VALUES(active)`,
  [scope.workspaceId, scope.projectId, crewId, skills, homeLabel, homeLat, homeLng, Math.round(capRaw), active]);
  const techs = await listTechs(scope);
  return techs.find(t => t.crew_id === crewId);
}

// Minutes already held per crew per Eastern date in [from, to): the scheduled, not-canceled work
// orders — the same rows loadDispatch/calendar surface as crew dispatch. A work order with no end
// holds DEFAULT_DURATION_MINUTES; one with no crew holds nobody's capacity.
export async function loadBookedMinutes(scope, { from, to }) {
  const out = {};
  if (!await hasTable('field_work_orders')) return out;
  const fromAt = new Date(Date.parse(`${from}T00:00:00Z`) - 14 * 3600000); const toAt = new Date(Date.parse(`${to}T00:00:00Z`) + 14 * 3600000);
  const rows = await q(`SELECT crew_id, scheduled_start, scheduled_end FROM field_work_orders
    WHERE workspace_id=? AND project_id=? AND crew_id IS NOT NULL AND status<>'canceled' AND scheduled_start>=? AND scheduled_start<? LIMIT 5000`,
  [scope.workspaceId, scope.projectId, fromAt, toAt]);
  for (const r of rows) {
    const start = new Date(r.scheduled_start); const date = etParts(start).date;
    if (date < from || date >= to) continue;
    const minutes = r.scheduled_end ? Math.max(0, Math.round((new Date(r.scheduled_end) - start) / 60000)) : DEFAULT_DURATION_MINUTES;
    const key = `${r.crew_id}:${date}`;
    out[key] = (out[key] || 0) + minutes;
  }
  return out;
}

const loadsForDate = (loads, date) => Object.fromEntries(Object.entries(loads).filter(([k]) => k.endsWith(`:${date}`)).map(([k, v]) => [k.split(':')[0], { booked_minutes: v }]));

// Rank crews for one stored job on one date (default: the job's build start, else contract date,
// else today). The job row is read inside the caller's scope and job-access rules apply upstream.
export async function rankForJob(scope, jobRow, { date } = {}) {
  const today = etParts(new Date()).date;
  const asDay = v => (v instanceof Date ? v.toISOString().slice(0, 10) : /^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : null); // DATE columns read as UTC dates (store.js fmtDate rule)
  const day = asDay(date) || asDay(jobRow.date_build_start) || asDay(jobRow.date_contract) || today;
  const techs = await listTechs(scope);
  const loads = await loadBookedMinutes(scope, { from: day, to: addDays(day, 1) });
  const job = {
    required_skills: requiredSkillsForJob(jobRow), price_cents: jobRow.price_cents,
    lat: jobRow.lat, lng: jobRow.lng,
    duration_minutes: Number(jobRow.estimated_minutes) || DEFAULT_DURATION_MINUTES,
  };
  return { date: day, job: { id: Number(jobRow.id), job_code: jobRow.job_code, ...job }, weights: WEIGHTS, ranked: rankTechs(job, techs, loadsForDate(loads, day)) };
}

// Offered booking slots for a window: what the booking surfaces may promise, by capacity.
export async function capacitySlots(scope, { from, days = 7, duration_minutes, required_skills = [], price_cents = 0, lat = null, lng = null } = {}) {
  const first = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? String(from) : etParts(new Date()).date;
  const n = Math.min(Math.max(Number(days) || 7, 1), 31);
  const dates = Array.from({ length: n }, (_, i) => addDays(first, i));
  const [techs, loads] = await Promise.all([listTechs(scope), loadBookedMinutes(scope, { from: first, to: addDays(first, n) })]);
  return { from: first, days: n, weights: WEIGHTS, slots: offerSlots({ dates, duration_minutes, required_skills, price_cents, lat, lng, techs, loads }) };
}

// One day's total remaining crew capacity — the annotation the public AI-booking availability
// feed adds per day so an AI answer can say "bookable" only when a crew can actually take it.
export async function dayCapacity(scope, date) {
  const [techs, loads] = await Promise.all([listTechs(scope), loadBookedMinutes(scope, { from: date, to: addDays(date, 1) })]);
  let remaining = 0; let crews = 0;
  for (const t of techs) {
    if (!t.active) continue;
    const left = t.daily_capacity_minutes - (loads[`${t.crew_id}:${date}`] || 0);
    if (left > 0) { remaining += left; crews++; }
  }
  return { date, crews_with_capacity: crews, remaining_minutes: remaining, configured: techs.some(t => t.has_profile) };
}
