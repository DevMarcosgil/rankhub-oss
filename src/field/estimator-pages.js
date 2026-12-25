// src/field/estimator-pages.js — the pure rules behind the public Instant Estimator results and the owner's settings
// (migration 328, Roofr parity lane G, rows RX-w7-09..21). No database, no network, no default price: every dollar that can
// reach a homeowner is built from numbers the owner typed (a material's low and high price per roofing square) and a roof
// area that came from a drawn measure or, when the owner switched it on, the footprint the homeowner typed. Money is integer
// cents. src/field/estimator-core.js keeps the three gates (decide()); this file only shapes what is shown once they hold.

import { calculateMonthlyPaymentCents } from './roofr-estimator-compat.js';

export const BAND_KEYS = ['low', 'medium', 'steep', 'flat'];
export const BAND_LABEL = { low: 'Low slope (up to 4/12)', medium: 'Medium slope (5/12 to 8/12)', steep: 'Steep (9/12 and up)', flat: 'Flat' };
// The rise per 12 used to turn a footprint into roof area for each band the homeowner can pick: the middle of a band, shown on
// the results page so nobody reads it as a measurement. Flat is 0.
export const BAND_RISE = { flat: 0, low: 4, medium: 6, steep: 10 };
export const MAX_MATERIALS = 12;
export const SMART_STEP_CENTS = 50000;      // 500-dollar steps under 25,000 dollars
export const SMART_STEP_BIG_CENTS = 100000; // 1,000-dollar steps from 25,000 dollars up
export const SMART_LIMIT_CENTS = 2500000;
export const FOOTPRINT_MIN = 200, FOOTPRINT_MAX = 20000;
// Acme Roofing's shingle, named by Marcos on 2026-11-17. A name only. No price is attached.
export const CRR_SHINGLE_NAME = 'GAF Timberline HDZ';
// Owner-typed public copy (migration 497). Empty means the page shows nothing for that slot. These are length guards, not copy.
export const NOTICE_MAX = 1500;
export const PRINT_MAX = 1500;
export const PENDING_MAX = 1500;
export const AUTO_CAP_MAX = 1000;

const whole = (v) => Number.isSafeInteger(v);

// ---------- slope and area ----------
export function pitchFactor(rise) {
  const r = Number(rise);
  if (!Number.isFinite(r) || r < 0 || r > 24) throw new Error('A pitch between 0 and 24 (rise per 12) is required');
  return Math.sqrt(1 + (r / 12) ** 2);
}
// The ground-floor footprint the homeowner typed × the slope factor of the band they picked. Returns whole square feet.
export function roofFromFootprint(footprintSqft, band) {
  const fp = Number(footprintSqft);
  if (!Number.isFinite(fp) || fp < FOOTPRINT_MIN || fp > FOOTPRINT_MAX) throw new Error(`Type the ground-floor area in square feet, between ${FOOTPRINT_MIN} and ${FOOTPRINT_MAX}.`);
  if (!(band in BAND_RISE)) throw new Error('Pick how steep the roof is first.');
  const factor = pitchFactor(BAND_RISE[band]);
  return { area_sqft: Math.round(fp * factor), factor: Math.round(factor * 1000) / 1000, footprint_sqft: Math.round(fp) };
}
// "Your roof by the numbers": the area, squares and slope the cards were priced on, and where the area came from.
export function roofNumbers({ area_sqft, band, source }) {
  const area = Math.round(Number(area_sqft));
  if (!(area > 0)) return null;
  return {
    sqft: area, squares: Math.round((area / 100) * 10) / 10, slope: BAND_LABEL[band] || 'Not given',
    source: source === 'typed' ? 'Worked out from the floor area you typed and the slope you picked. We confirm it on site.' : 'From a roof we measured on aerial imagery at this address.',
  };
}

// ---------- the range ----------
// low × (1 − lower %) … high × (1 + upper %), whole cents. 0 and 0 leave the typed range alone.
export function widenRange(lowCents, highCents, lowerPct = 0, upperPct = 0) {
  const lo = Number(lowerPct) || 0; const up = Number(upperPct) || 0;
  if (!whole(lowCents) || !whole(highCents) || highCents < lowCents) throw new Error('A low and a high in whole cents are required');
  if (lo < 0 || lo > 50 || up < 0 || up > 100) throw new Error('The range can widen by 0 to 50 percent below and 0 to 100 percent above');
  return { low_cents: Math.round(lowCents * (1 - lo / 100)), high_cents: Math.round(highCents * (1 + up / 100)) };
}
// "Smart" rounding: the low end down and the high end up to a 500-dollar step (a 1,000-dollar step from 25,000 dollars), so a shown range never
// sits inside the arithmetic one. 'exact' keeps whole cents as before.
export function stepRound(range, mode = 'exact') {
  if (mode !== 'step') return range;
  const step = (c) => (c < SMART_LIMIT_CENTS ? SMART_STEP_CENTS : SMART_STEP_BIG_CENTS);
  const low = Math.floor(range.low_cents / step(range.low_cents)) * step(range.low_cents);
  const high = Math.ceil(range.high_cents / step(range.high_cents)) * step(range.high_cents);
  return { low_cents: low, high_cents: high };
}
// Estimated monthly payment of an amount: the standard level-payment formula, apr in basis points (650 = 6.50 %), whole cents.
export function monthlyPaymentCents(principalCents, months, aprBp) {
  const n = Number(months); const bp = Number(aprBp);
  if (!whole(principalCents) || principalCents <= 0) throw new Error('An amount in whole cents above 0 is required');
  if (!Number.isInteger(n) || n < 1 || n > 360) throw new Error('Financing runs 1 to 360 months');
  if (aprBp == null || String(aprBp).trim() === '' || !Number.isInteger(bp) || bp < 0 || bp > 5000) throw new Error('The yearly rate is 0 to 50 percent');
  return calculateMonthlyPaymentCents(principalCents, n, bp);
}

// ---------- the cards ----------
// materials: the owner's active rows [{ name, description, <band>_low_cents, <band>_high_cents, story_cents_per_sq }].
// Returns one card per material that has BOTH ends typed for the band; a material without a price for that band is left out
// (it is "not offered"), never guessed. Nothing is returned when there is no area.
export function buildCards({ materials, areaSqft, band, buildings = null, stories, rangeLowerPct = 0, rangeUpperPct = 0, rounding = 'exact', financing = null }) {
  const sections = buildings || [{ sqft: Number(areaSqft), pitch: band }];
  if (!sections.length || sections.some(s => !(s.sqft > 0) || !BAND_KEYS.includes(s.pitch))) return [];
  const multi = Number(stories) >= 2;
  const out = [];
  for (const m of materials || []) {
    // Keep integer cents per square times whole square feet until the final division.
    // A material must cover every building before it can be offered for the property.
    let low = 0, high = 0, complete = true;
    const extra = multi && whole(Number(m.story_cents_per_sq)) && Number(m.story_cents_per_sq) > 0 ? Number(m.story_cents_per_sq) : 0;
    for (const section of sections) {
      const lo = Number(m[`${section.pitch}_low_cents`]);
      const hi = Number(m[`${section.pitch}_high_cents`]);
      if (!whole(lo) || !whole(hi) || lo <= 0 || hi < lo) { complete = false; break; }
      low += section.sqft * (lo + extra);
      high += section.sqft * (hi + extra);
    }
    if (!complete) continue;
    const raw = { low_cents: Math.round(low / 100), high_cents: Math.round(high / 100) };
    const r = stepRound(widenRange(raw.low_cents, raw.high_cents, rangeLowerPct, rangeUpperPct), rounding);
    const card = { name: String(m.name), description: String(m.description || ''), low_cents: r.low_cents, high_cents: r.high_cents, monthly_low_cents: null, monthly_high_cents: null };
    if (r.low_cents > 0 && financing && financing.on && financing.months && financing.apr_bp != null) {
      card.monthly_low_cents = monthlyPaymentCents(r.low_cents, financing.months, financing.apr_bp);
      card.monthly_high_cents = monthlyPaymentCents(r.high_cents, financing.months, financing.apr_bp);
    }
    out.push(card);
  }
  return out;
}

// ---------- the owner's materials form ----------
// Fields: m<i>_name, m<i>_description, m<i>_<band>_low, m<i>_<band>_high (dollars per square), m<i>_story (dollars per square
// added for two or more stories), m<i>_active. Returns normalised rows or throws an Error whose message says what to fix. A row
// with no name and no prices is skipped. A band with one end typed and not the other is refused.
export function parseMaterialsForm(input, centsOfDollars, maxCents = 100000000) {
  const rows = [];
  for (let i = 0; i < MAX_MATERIALS; i++) {
    const name = String(input[`m${i}_name`] ?? '').trim();
    const any = BAND_KEYS.some((b) => String(input[`m${i}_${b}_low`] ?? '').trim() || String(input[`m${i}_${b}_high`] ?? '').trim());
    if (!name && !any) continue;
    if (!name) throw new Error(`Material ${i + 1}: type a name.`);
    if (name.length > 80) throw new Error(`Material ${i + 1}: the name is too long.`);
    const row = { name, description: String(input[`m${i}_description`] ?? '').trim().slice(0, 600), active: input[`m${i}_active`] === undefined ? true : ['1', 'on', 'true', true, 1].includes(input[`m${i}_active`]) };
    let offered = 0;
    for (const b of BAND_KEYS) {
      const lo = String(input[`m${i}_${b}_low`] ?? '').trim(); const hi = String(input[`m${i}_${b}_high`] ?? '').trim();
      if (!lo && !hi) { row[`${b}_low_cents`] = null; row[`${b}_high_cents`] = null; continue; }
      const l = centsOfDollars(lo); const h = centsOfDollars(hi);
      if (l == null || h == null || l <= 0 || h <= 0) throw new Error(`${name}, ${BAND_LABEL[b]}: type both a low and a high price per square in dollars.`);
      if (l > maxCents || h > maxCents) throw new Error(`${name}, ${BAND_LABEL[b]}: that price is too large.`);
      if (h < l) throw new Error(`${name}, ${BAND_LABEL[b]}: the high price cannot be below the low price.`);
      row[`${b}_low_cents`] = l; row[`${b}_high_cents`] = h; offered++;
    }
    if (!offered) throw new Error(`${name}: type a price for at least one slope.`);
    const st = String(input[`m${i}_story`] ?? '').trim();
    if (st) { const c = centsOfDollars(st); if (c == null || c <= 0 || c > maxCents) throw new Error(`${name}: the extra price for two or more stories is a dollar amount per square.`); row.story_cents_per_sq = c; } else row.story_cents_per_sq = null;
    rows.push(row);
  }
  return rows;
}

// ---------- typed questions ----------
// The catalogue the owner switches on per link. Labels are ours. kind 'choice' has a closed list; 'text' is free (max 300).
export const QUESTIONS = [
  { key: 'building_type', label: 'What kind of building is it?', kind: 'choice', options: ['House', 'Townhome', 'Duplex or small apartment', 'Small business', 'Other'] },
  { key: 'current_material', label: 'What is on the roof now?', kind: 'choice', options: ['Asphalt shingle', 'Metal', 'Flat membrane', 'Tile', 'Wood shake', 'Not sure'] },
  { key: 'desired_material', label: 'What would you like on it?', kind: 'choice', options: ['Asphalt shingle', 'Metal', 'Flat membrane', 'Tile', 'Not sure yet'] },
  { key: 'timeline', label: 'When do you want the work done?', kind: 'choice', options: ['As soon as possible', 'Within a month', 'In one to three months', 'Just planning'] },
  { key: 'financing', label: 'Would you like to pay over time?', kind: 'choice', options: ['Yes', 'No', 'Maybe'] },
  { key: 'damage', label: 'Is there damage you know of?', kind: 'choice', options: ['A leak right now', 'Missing or loose roofing', 'Storm damage', 'None that I know of'] },
  { key: 'insurance', label: 'Is an insurance claim involved?', kind: 'choice', options: ['Yes', 'No', 'Not sure'] },
  { key: 'solar', label: 'Do you have, or plan, solar panels?', kind: 'choice', options: ['Yes', 'No', 'Not sure'] },
  { key: 'roof_age', label: 'About how old is the roof?', kind: 'choice', options: ['Under 5 years', '5 to 10 years', '10 to 20 years', 'Over 20 years', 'Not sure'] },
  { key: 'referral', label: 'How did you hear about us?', kind: 'text' },
  { key: 'property_role', label: 'What is your connection to the property?', kind: 'choice', options: ['I own it', 'I rent it', 'I manage it', 'Other'] },
  { key: 'hoa', label: 'Is a homeowners association involved?', kind: 'choice', options: ['Yes', 'No', 'Not sure'] },
  { key: 'roof_access', label: 'How can a crew reach the roof?', kind: 'choice', options: ['A ladder from the ground', 'From a deck or low roof', 'I am not sure'] },
  { key: 'chimney', label: 'Is there a chimney?', kind: 'choice', options: ['Yes', 'No', 'Not sure'] },
  { key: 'skylights', label: 'Are there skylights?', kind: 'choice', options: ['Yes', 'No', 'Not sure'] },
  { key: 'layers', label: 'How many layers of roofing are on it?', kind: 'choice', options: ['One', 'Two or more', 'Not sure'] },
  { key: 'gutters', label: 'Should the gutters be looked at too?', kind: 'choice', options: ['Yes', 'No'] },
  { key: 'preferred_contact', label: 'How should we reach you?', kind: 'choice', options: ['Phone', 'Email', 'Either'] },
];
export const QUESTION_KEYS = QUESTIONS.map((q) => q.key);

// RX-w7-15 / RX-w7-16. Pitch choices the homeowner sees. Flat is "not offered" until the owner has priced that slope.
// The factor is the geometric rise of the band (pitchFactor), never a copied figure.
export function publicPitchChoices(flatOffered = false) {
  const factor = (band) => Math.round(pitchFactor(BAND_RISE[band]) * 1000) / 1000;
  return [
    { value: '', label: 'Not sure', factor: null, offered: true },
    { value: 'low', label: 'Low', factor: factor('low'), offered: true },
    { value: 'medium', label: 'Moderate', factor: factor('medium'), offered: true },
    { value: 'steep', label: 'Steep', factor: factor('steep'), offered: true },
    { value: 'flat', label: flatOffered ? 'Flat' : 'Flat — not offered', factor: factor('flat'), offered: !!flatOffered },
  ];
}
const asList = (v) => (v == null || v === '' ? [] : (Array.isArray(v) ? v : [v]));
// One row per building the homeowner named. At most 8. An empty pitch is "not sure".
export function readStructures(input = {}) {
  const names = asList(input.structure_name);
  const pitches = asList(input.structure_pitch);
  const feet = asList(input.structure_footprint);
  const n = Math.max(names.length, pitches.length, feet.length);
  if (n > 8) throw new Error('Include up to eight buildings.');
  const out = [];
  for (let i = 0; i < Math.min(n, 8); i++) {
    const pitch = String(pitches[i] ?? '').trim();
    if (pitch && !BAND_KEYS.includes(pitch)) throw new Error('Choose a listed pitch or Not sure.');
    const label = String(names[i] ?? '').trim().slice(0, 40);
    const area = (i === 0 && !feet[i]) ? input.footprint : feet[i];
    const raw = String(area ?? '').replace(/,/g, '').trim();
    if (!label && !pitch && !raw) continue;
    const footprint = raw === '' ? null : Number(raw);
    if (footprint !== null && (!Number.isSafeInteger(footprint) || footprint <= 0)) throw new Error('Type a positive whole number of square feet for each building.');
    out.push({ name: label || `Building ${out.length + 1}`, pitch, footprint });
  }
  if (!out.length && BAND_KEYS.includes(String(input.pitch_band || ''))) out.push({ name: 'Building 1', pitch: String(input.pitch_band), footprint: null });
  return out;
}
// 'single' / '1' is one story. 'multiple' / '2' / '3' is more than one. Anything else is unanswered.
export function storiesOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === '1' || s === 'single' || s === 'no') return '1';
  if (s === '2' || s === 'multiple' || s === 'yes') return '2';
  if (s === '3') return '3';
  return '';
}
export const storiesLabel = (code) => (code === '1' ? 'single story' : (code === '2' || code === '3' ? 'multiple stories' : ''));
const QBY = new Map(QUESTIONS.map((q) => [q.key, q]));
export const questionOf = (key) => QBY.get(key) || null;

// Owner form: qs_<key> = '' (off) | 'ask' | 'required'. Returns [{ key, required }] in catalogue order.
export function parseQuestionSet(input) {
  const out = [];
  for (const q of QUESTIONS) {
    const v = String(input?.[`qs_${q.key}`] ?? '');
    if (v === 'ask' || v === 'required') out.push({ key: q.key, required: v === 'required' });
  }
  return out;
}
// A stored set (JSON text or array) → clean list; unknown keys are dropped.
export function cleanQuestionSet(raw) {
  let v = raw; if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  if (!Array.isArray(v)) return [];
  const seen = new Set();
  return v.filter((x) => x && QBY.has(x.key) && !seen.has(x.key) && seen.add(x.key)).map((x) => ({ key: x.key, required: !!x.required }));
}
// The homeowner's answers: qa_<key>. A choice outside the list is refused; a required one left blank is refused with its label.
export function readAnswers(set, input) {
  const answers = [];
  for (const s of set) {
    const q = QBY.get(s.key); if (!q) continue;
    const a = String(input?.[`qa_${s.key}`] ?? '').trim().slice(0, 300);
    if (!a) { if (s.required) throw new Error(`Please answer: ${q.label}`); continue; }
    if (q.kind === 'choice' && !q.options.includes(a)) throw new Error(`Please pick one of the answers for: ${q.label}`);
    answers.push({ key: q.key, label: q.label, answer: a });
  }
  return answers;
}

// ---------- the contact step ----------
// Rules of the gate in front of the results. Returns what to store; throws a sentence the page shows.
export function checkContact({ phone, requirePhone = false, termsUrl = '', terms, smsOn = false, sms }) {
  const on = (v) => v === true || v === '1' || v === 1 || v === 'on' || v === 'true';
  if (requirePhone && String(phone ?? '').replace(/\D/g, '').length < 7) throw new Error('Please type a phone number we can reach you on.');
  if (termsUrl && !on(terms)) throw new Error('Please tick the box to agree to the terms before we show the estimate.');
  return { terms_at: termsUrl && on(terms) ? new Date() : null, sms_consent: smsOn && on(sms) ? 1 : 0 };
}
// Only a plain web address may become a link on the public page.
export function safeUrl(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  try { const u = new URL(s); return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString().slice(0, 500) : ''; } catch { return ''; }
}

// ---------- funnel ----------
// rows: [{ step, n }] (distinct visitors per step). Returns the counts and the share that reached the next step.
export function funnelOf(rows) {
  const n = (s) => Number((rows || []).find((r) => r.step === s)?.n || 0);
  const opened = n('opened'); const results = n('results'); const proposal = n('proposal');
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
  const questions = (rows || []).filter((r) => String(r.step).startsWith('q:')).map((r) => ({ key: String(r.step).slice(2), label: QBY.get(String(r.step).slice(2))?.label || String(r.step).slice(2), n: Number(r.n) })).sort((a, b) => b.n - a.n);
  return { opened, results, proposal, results_pct: pct(results, opened), proposal_pct: pct(proposal, results), questions };
}

// ---------- public notice and print (migration 497) ----------
// A CSS string for `content:`. Quotes, backslashes, newlines and angle brackets are escaped so the value cannot close the style tag.
export function cssContent(text) {
  const s = String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r\n|\r|\n/g, '\\A ')
    .replace(/</g, '\\3c ')
    .replace(/>/g, '\\3e ');
  return `"${s}"`;
}
// The print rule, or '' when the per-link switch is off. The page emits this only in that case.
export function printSuppressionCss(on, text) {
  if (!on) return '';
  return `@media print { body * {display:none} body::after {content: ${cssContent(text)} } }`;
}

// The name a homeowner may see above a public estimate. An internal workspace name is never that name.
// A stored business, trade or legal name is returned in full: this does not abbreviate it and does not expand a short one.
export function publicBusinessName({ workspaceName = '', workspacePlan = '', businessName = '', tradeName = '', legalName = '' } = {}) {
  const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const internalLabel = (v) => /\(\s*internal\s*\)/i.test(v);
  const ws = clean(workspaceName);
  const planInternal = String(workspacePlan || '').toLowerCase() === 'internal';
  const blocked = new Set();
  if (planInternal && ws) blocked.add(ws.toLowerCase());
  const candidates = [businessName, tradeName, legalName];
  if (!planInternal) candidates.push(workspaceName);
  for (const raw of candidates) {
    const name = clean(raw);
    if (!name || internalLabel(name) || blocked.has(name.toLowerCase())) continue;
    return name;
  }
  return '';
}

// ---------- marketing templates ----------
// Three short pieces of copy with the link filled in, in our own words and free of prices or promises. Returns plain text only;
// the page escapes it.
export function shareKit({ business, url }) {
  const b = String(business || 'our team').trim().slice(0, 80) || 'our team';
  const u = String(url || '').trim();
  return [
    { id: 'sign', title: 'Yard sign or truck', text: `Curious what your roof could cost? Get a free range in two minutes: ${u}` },
    { id: 'postcard', title: 'Postcard or door hanger', text: `${b}: see a price range for your roof from your phone, no appointment needed. Scan the code or visit ${u}` },
    { id: 'social', title: 'Social post or email', text: `Thinking about a new roof? ${b} made a quick estimate tool. Type your address, pick a material, and see a range right away: ${u}` },
  ];
}
