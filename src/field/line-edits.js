// src/field/line-edits.js — Roofr lane L2 (2026-11-01): per-line edits on a proposal option, the adjusted subtotal and the
// sales tax. Pure: no database. Stored inside field_proposals.option_edits (no migration), under
//   options[key].lines[catalog_id] = { rate_bp, linked, show, section,
//       coverage, waste_pct, unit_cost_cents, qty, measure_keys, tax_bp }     (a missing key = follow the catalog / template)
//   options[key].subtotal_override_cents   the "adjusted subtotal" typed by the estimator
//   options[key].tax_override_cents        the option's sales tax typed by hand
//   options[key].min_rate_bp               minimum margin / markup for that option (flags it when the rate goes under)
//   settings.{show_line_subtotals, show_section_subtotals}   customer page and PDF toggles
//   settings.{trip_credit_cents, priority_pct}   2026-11-13 offer notes under the options (offerNotes); never change a total
// Waste is typed (owner rule 2026-11-01): a typed line waste always wins; the measure's recommended % is reference only.
import { measureKeysOf } from './catalog.js';
import { fail } from '../crm/store.js';

export const LINE_FIELDS = ['coverage', 'waste_pct', 'unit_cost', 'qty', 'mapping', 'tax_pct'];
const lastOf = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
const rdiv = (n, d) => Math.round(n / d);

// One typed value from the form. Blank clears it (back to the catalog / template). Returns the value to store, or null to clear.
export function lineValue(field, raw) {
  const s = String(lastOf(raw) ?? '').trim().replace(/[$,%]/g, '').replace(/,/g, '');
  if (field === 'mapping') {
    const keys = measureKeysOf(String(lastOf(raw) ?? ''));
    return String(lastOf(raw) ?? '').trim() === '' ? null : keys;
  }
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n)) fail(400, `${LABEL[field] || field} must be a number`);
  if (field === 'coverage') { if (!(n > 0) || n > 100000) fail(400, 'Coverage must be more than 0'); return Math.round(n * 10000) / 10000; }
  if (field === 'waste_pct') { if (n < 0 || n > 100) fail(400, 'Waste must be from 0 to 100%'); return Math.round(n * 100) / 100; }
  if (field === 'unit_cost') { if (n < 0 || n > 100000000) fail(400, 'Unit cost must be 0 or more'); return Math.round(n * 100); }
  if (field === 'qty') { if (n <= 0 || n > 1000000) fail(400, 'Quantity must be a number more than 0'); return Math.round(n * 1000) / 1000; }
  if (field === 'tax_pct') { if (n < 0 || n > 100) fail(400, 'Sales tax must be from 0 to 100%'); return Math.round(n * 100); }
  return n;
}
const LABEL = { coverage: 'Coverage', waste_pct: 'Waste', unit_cost: 'Unit cost', qty: 'Quantity', mapping: 'Mapping', tax_pct: 'Sales tax' };

// Whole dollars-and-cents typed on an option ("3,200.00"); blank = none.
export function centsValue(raw, label) {
  const s = String(lastOf(raw) ?? '').trim().replace(/[$,]/g, '');
  if (s === '') return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100000000) fail(400, `${label} must be an amount of 0 or more`);
  return Math.round(n * 100);
}

// The catalog item as this proposal line sees it. A typed coverage, waste, unit cost or mapping replaces the catalog's.
// waste_typed makes catalog.wasteFor leave it alone, so the proposal-wide waste never overrides a line the estimator typed.
export function itemWithEdit(item, e) {
  if (!e) return item;
  const out = { ...item };
  if (e.coverage != null) out.coverage = Number(e.coverage);
  if (e.waste_pct != null) { out.waste_pct = Number(e.waste_pct); out.waste_typed = true; }
  if (e.unit_cost_cents != null) out.cost_cents = Number(e.unit_cost_cents);
  if (Array.isArray(e.measure_keys)) { out.measure_keys = e.measure_keys; out.measure_key = e.measure_keys[0] || 'each'; }
  return out;
}
export const hasItemEdit = (e) => !!e && (e.coverage != null || e.waste_pct != null || e.unit_cost_cents != null || Array.isArray(e.measure_keys));

// The adjusted subtotal: the estimator types the price; COGS stays, gross profit and margin follow from it.
export function adjustSubtotal(subtotalCents, costCents, overrideCents) {
  if (overrideCents == null || subtotalCents == null) return { subtotal_cents: subtotalCents, adjustment_cents: 0, calc_subtotal_cents: null };
  return { subtotal_cents: Number(overrideCents), adjustment_cents: Number(overrideCents) - Number(subtotalCents), calc_subtotal_cents: Number(subtotalCents) };
}

// The option's sales tax. Nothing typed on any line and no override: the proposal rate on the discounted subtotal (the original formula).
// Otherwise each line is taxed at its own rate (tax_bp, else the proposal rate) on its share of the discounted subtotal, and the
// adjustment (adjusted subtotal minus the lines) is taxed at the proposal rate. A typed tax override wins over everything.
export function optionTax(o, net, rateBp) {
  const rate = Number(rateBp) || 0;
  if (o.tax_override_cents != null) return { tax_cents: Number(o.tax_override_cents), mixed: false, overridden: true };
  const lines = (o.lines || []).filter(l => l.line_total_cents != null);
  const mixed = lines.some(l => l.tax_bp != null && Number(l.tax_bp) !== rate);
  if (!lines.some(l => l.tax_bp != null)) return { tax_cents: rdiv(net * rate, 10000), mixed: false, overridden: false };
  const sub = Number(o.subtotal_cents);
  if (!(sub > 0)) return { tax_cents: 0, mixed, overridden: false };
  let tax = 0;
  for (const l of lines) tax += rdiv(rdiv(Number(l.line_total_cents) * net, sub) * (l.tax_bp == null ? rate : Number(l.tax_bp)), 10000);
  if (o.adjustment_cents) tax += rdiv(rdiv(Number(o.adjustment_cents) * net, sub) * rate, 10000);
  return { tax_cents: tax, mixed, overridden: false };
}

export const SETTING_DEFAULTS = { show_line_subtotals: true, show_section_subtotals: true, expires: true, expires_days: 30, trip_credit_cents: null, priority_pct: null, offer_financing: false };
export const MAX_TRIP_CREDIT_CENTS = 1000000; // $10,000: a trip fee above that is a typo
export const tripCreditOf = (v) => { const n = Number(v); return v != null && v !== '' && Number.isSafeInteger(n) && n > 0 && n <= MAX_TRIP_CREDIT_CENTS ? n : null; };
export const priorityPctOf = (v) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) && n > 0 && n <= 100 ? Math.round(n * 100) / 100 : null; };
export function settingsOf(edits) {
  const s = edits && typeof edits.settings === 'object' && edits.settings ? edits.settings : {};
  const days = Number(s.expires_days);
  return { show_line_subtotals: s.show_line_subtotals !== false, show_section_subtotals: s.show_section_subtotals !== false, expires: s.expires !== false, expires_days: Number.isInteger(days) && days >= 1 && days <= 365 ? days : 30,
    trip_credit_cents: tripCreditOf(s.trip_credit_cents), priority_pct: priorityPctOf(s.priority_pct), offer_financing: s.offer_financing === true };
}

// 2026-11-13 (owner-approved for CRR repair work): two notes shown once under the options on the customer page and the PDF.
// Notes only: no option total, tax or signed amount changes. Whether the trip fee was already paid is not known here, so the
// note says what it is and that it is credited. Priority prices are per ready option, from its customer total, rounded to cents.
const usd = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const priorityCents = (totalCents, pct) => Math.round(Number(totalCents) * (1 + Number(pct) / 100));
export function offerNotes(view) {
  const out = [];
  const trip = tripCreditOf(view && view.trip_credit_cents);
  if (trip) out.push(`Trip fee: ${usd(trip)} for the visit and inspection, credited in full toward the option you approve.`);
  const pct = priorityPctOf(view && view.priority_pct);
  const ready = ((view && view.options) || []).filter(o => o && o.ready && o.total_cents != null && Number.isFinite(Number(o.total_cents)));
  if (pct && ready.length) out.push(`Priority scheduling: add ${pct}% to any option (${ready.map(o => `${o.label} ${usd(priorityCents(o.total_cents, pct))}`).join('; ')}) and we finish by the end of the week we start, or the priority fee is waived.`);
  return out;
}
// RX-w8-26: the financing line shown under the options when the proposal's Offer financing setting is on AND a
// GoodLeap login is saved for the project (the caller checks the connection; this text is pure). No rate, term or
// approval is promised: GoodLeap decides those with the customer, so the line only names the route.
export const FINANCING_NOTE = 'Financing is available through GoodLeap: ask us about paying over time for the option you approve.';
export const financingNote = () => FINANCING_NOTE;
