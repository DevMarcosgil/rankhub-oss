// src/field/proposals.js — Good / Better / Best proposals with e-signature (migration 098, contracts §7). A proposal reuses
// a crm_documents row (kind 'proposal'; its public_token is the /p/<token> link; its own P- counter) and keeps its options
// frozen as JSON. Each option is priced by plan 1's priceOption over the measure totals (catalog cost with purchase tax ×
// the option's margin or markup); this module adds the proposal's discount and the customer sales tax (tax_rate_bp,
// default 0: no tax line) so the frozen JSON carries every number the page and the PDF show. Nothing here moves money:
// payments are off (spec 2026-10-03). Roofr re-audit lane B (2026-10-30, migration 323): per-option profit type and
// margin with per-line rates linked to it (RF-04), unlimited options, upgrades and customer multi-select (RF-05), a
// confirm before measurements replace quantities (RF-06), and sending by email or text with a status timeline (RF-12).
import crypto from 'node:crypto';
import { ROUNDING_MODES } from './roofr-proposal-rounding.js';
import { hashToken } from '../util/token-hash.js';
import { mintLink, DOC_TOKEN_SQL, CO_TOKEN_SQL } from '../crm/public-links.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { q, one } from '../db.js';
import { tx, txRetry, fail, str, idOf, activity, createContact, emailOf } from '../crm/store.js';
import { withFlags } from '../context.js'; // RX-w8-01: a co-signer contact made from the builder starts no automation
import { requireJobAccess, jobFilterSql } from './job-access.js'; // BUG-002: assigned-only roles
import { checkProposalOptions, checkFieldLines } from './catalog-offices.js';
import { catalogById, wasteFor } from './catalog.js';
import { getProfile } from './workspace-profile.js'; // L2 (RX-w6-10): the workspace default profit type, % and minimum for a new option
import { LINE_FIELDS, lineValue, centsValue, itemWithEdit, hasItemEdit, adjustSubtotal, optionTax, settingsOf, offerNotes, FINANCING_NOTE, MAX_TRIP_CREDIT_CENTS } from './line-edits.js'; // Roofr lane L2: per-line edits, adjusted subtotal, sales tax // roof parts: catalog items ticked on a proposal option
import { goodleapSaved } from './goodleap.js'; // RX-w8-26: the Offer financing setting only shows when a GoodLeap login is saved
import { textingConfigured, TEXTING_NOT_CONFIGURED } from '../crm/phone/provider.js'; // texting on (owner, Nov 29 2026): configured = flag on or a Twilio connection saved
import { emitEvent } from '../crm/events.js';
import { enqueue } from '../jobs.js';
import { config } from '../config.js';
import { priceOf, priceOption, groupBySection, renderTags, readProposalTemplate, itemsByIdFor, OPTION_LABELS, OPTIONS as TEMPLATE_OPTIONS, PROFIT_TYPES, priceLinesByMargin, profitOf, totalsFromInput, PREVIEW_KEYS, seedEditsFromTemplate, settingsOf as templateSettingsOf } from './templates.js';
import { DOC_EMAIL_JOB, OFF_DETAIL, outboundEmailOn, composeDocText, docLink } from '../crm/doc-email.js';
import { composeFromTemplate } from '../crm/doc-templates.js'; // RX-w5-33 (on top of RF-12's gated email path): the proposal email is the editable system template with a View Proposal button
import { readMeasure, measurePdfFile, renderReportPages, reportPagesOf } from './measure.js';
import { REPORT_PAGES } from './pdf.js';
import { jpegOrientation, stripMetadata } from './exif-strip.js';
import { previewGate } from './proposal-preview.js'; // L3: what blocks a preview or an in-person signature
import { withRichHtml } from './rich-text.js'; // L3 (RX-w3-24): the page HTML of a rich text section, built from the safe tree
import { resolveSections, captionsFromInput, captionsOf, withPills, signersFrom, excludedPagesOf, keptPages, pdfSlots, withPdfSection, withoutPdfSection, documentPhotosOf, MAX_DOCUMENT_PHOTOS, planOf } from './proposal-sections.js'; // Roofr lane H: ordered sections + cover layout; L3: photo captions
import { branding as workspaceBranding, brandCss, freezeLocationBrand } from './settings.js'; // r11 BUG-026: logo + colour on the proposal PDF
import { readProjectBranding } from './project-branding.js'; // per-project logo/colour wins over the workspace branding
import { stampNewProposal, repSignatureOf, companySignatureAtSend } from './rep-signature.js'; // RX-w3-38 / RX-w3-39
import { documentBrand } from '../crm/doc-brand.js'; // company name, phone, email, address, website on the proposal PDF
import { totalsOf, lineTotalCents, normalizeSections, withLineIds, MAX_LINES as CO_MAX_LINES, MAX_TAX_BP as CO_MAX_TAX_BP, MAX_DELTA_CENTS as MAX_DELTA } from './change-order-calc.js'; // Roofr RX-w3-19: the change-order builder's money rules (pure)
import { centsOf, money, dateOf, businessDay, businessTime, fromBusinessTime, writeLog, QUOTE_STATUSES, searchJobCustomers, signDocument, parseSignaturePng, listSignatures, readSignaturePng } from './store.js';

export const OPTION_KEYS = ['good', 'better', 'best'];
export const STATUSES = ['draft', 'sent', 'viewed', 'partially_signed', 'signed', 'declined', 'expired', 'voided']; // r12 BQ-28: partially_signed = co-signer pending; voided (915): a sent/signed proposal killed by the trash confirm — its link resolves to the voided state
export const DRIVE_NOTE = 'Not mirrored to Drive yet (the Drive mirror for proposal PDFs is a recorded follow-up).';
// r6 photoai (2026-10-05): the signed PDF is copied to Drive <JobID>/Proposal-<id>-signed.pdf by the
// field/proposal-mirror job (src/jobs/field_proposal_mirror.js), queued right after the signed PDF is written.
export const PROPOSAL_MIRROR_JOB = 'field/proposal-mirror';
export const SIGNED_DRIVE_NOTE = 'A copy of this signed PDF is filed in the job folder on Google Drive when Drive is connected.';
export const enqueueProposalMirror = (scope, id) => enqueue(PROPOSAL_MIRROR_JOB, { key: `proposal-signed:${Number(id)}`, proposal_id: Number(id), projectId: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
export const NO_MEASURE = 'No measure attached: only "each" items and template quantity overrides have a quantity.';
export const MAX_TAX_BP = 2500;
export const KIND = 'proposal';
export const TOKEN = /^[a-f0-9]{32}$/;
// Public links are minted on demand (src/crm/public-links.js); a new proposal or change order starts with none.
export const rdiv = (n, d) => Math.round(n / d); // half up on the non-negative integers used here
// JSON columns come back as strings on MariaDB and as objects on MySQL 8; accept both.
export const parse = (v, fb) => { if (v == null) return fb; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fb; } };
export const reader = { all: q, get: one, run: q };

// ---------- pricing ----------
// Roof parts: what an option that is not ready can already say. The price of the lines that have a cost (at the option's own
// margin or markup; null while no rate is set), the count of items still without a cost, and the mapped items that have no
// measured quantity yet (kept so the page can offer a quantity box on them). Staff view only: the customer pages never read it.
export function partialOf(lines, spec, unquantified = []) {
  const priced = lines.filter(l => l.cost_cents != null);
  const cost = priced.reduce((a, l) => a + Number(l.cost_cents), 0);
  let price = null;
  if (priced.length && (spec.rate_bp != null || (spec.mode === 'line' && spec.default_on === false))) {
    if (spec.mode === 'line') {
      const r = priceLinesByMargin(priced.map(l => ({ ...l, key: String(l.catalog_id) })), { profit_type: spec.pricing, rate_bp: spec.rate_bp, line_edits: spec.line_edits, default_on: spec.default_on !== false });
      price = r.lines.reduce((a, l) => a + (l.price_cents ?? 0), 0);
    } else price = priceOf(cost, spec.pricing, spec.rate_bp);
  }
  const needsPrice = new Set([...lines.filter(l => l.cost_cents == null).map(l => Number(l.catalog_id)), ...unquantified.filter(u => u.unit_cost_cents == null && !u.zero).map(u => Number(u.catalog_id))]);
  return { partial_cost_cents: priced.length ? cost : null, partial_price_cents: price, unpriced_count: needsPrice.size, unquantified: unquantifiedOf(unquantified) };
}
// The mapped parts an option lists without a quantity: not measured on this roof, or ticked by hand and measured at 0 (zero: true,
// which does not block the option). The page offers a quantity box on each.
export const unquantifiedOf = (list) => (list || []).map(u => ({ catalog_id: Number(u.catalog_id), name: u.name, type: u.type, unit: u.unit, keys: u.keys || [], unit_cost_cents: u.unit_cost_cents ?? null, zero: !!u.zero }));
// One option from plan 1's priceOption. Not ready (NULL cost, unmeasured key, banded item without a pitch, no rate) →
// lines keep their quantities and costs, but there is no price and the reasons are listed in `incomplete`.
// wastePct (Roofr lane 1) is the proposal's waste %: it replaces the waste of material priced by roof area (catalog.wasteFor).
// Lane B (RF-04 / RF-05): `edits` is the proposal's option_edits (editsOf). Every option, template or extra, is priced through
// one synthetic single-option template so the quantity math (catalog.js qtyFor, waste, pitch bands, purchase taxes) is the
// same code path as before; mode 'line' then reprices the lines by their own margins (templates.js priceLinesByMargin).
export function buildOption(template, key, totals, itemsById, wastePct = null, edits = null, roundQty = 1) { // roundQty (RF-03): the proposal's "Round quantities" switch, 1 rounds adjusted quantities up to whole units
  const spec = optionSpecs(template, edits).find(s => s.key === key);
  if (!spec || !spec.items.length) return null;
  const synth = { ...template, options: { good: { label: spec.label, pricing: spec.pricing, rate_bp: spec.mode === 'line' && spec.default_on === false ? (spec.rate_bp ?? 0) : spec.rate_bp, description: spec.description } }, items: spec.items.map(i => ({ ...i, option: 'good', rounding_mode: spec.line_edits?.[i.catalog_id]?.rounding_mode })) };
  // Roofr lane L2: a line's typed coverage, waste, unit cost or mapping replaces the catalog's for this proposal only.
  let itemsMap = itemsById;
  for (const [cid, le] of Object.entries(spec.line_edits || {})) {
    if (hasItemEdit(le) && itemsById.has(Number(cid))) { if (itemsMap === itemsById) itemsMap = new Map(itemsById); itemsMap.set(Number(cid), itemWithEdit(itemsById.get(Number(cid)), le)); }
  }
  const p = priceOption(synth, 'good', totals || {}, itemsMap, wastePct, { round: !!Number(roundQty) });
  if (p.empty) return null;
  const incomplete = [...p.incomplete];
  if (p.missing_rate) incomplete.push(spec.mode === 'line' || spec.extra ? 'no margin or markup set on this option' : 'no margin or markup set on the template');
  if (!p.ready && !incomplete.length) incomplete.push('no item has a quantity');
  let lines = p.lines.map(l => {
    const e = spec.line_edits[String(l.catalog_id)] || null;
    const section = e && e.section ? e.section : l.section;
    const it = itemsMap.get(Number(l.catalog_id)); const ti = spec.items.find(i => Number(i.catalog_id) === Number(l.catalog_id));
    return {
      catalog_id: Number(l.catalog_id), name: l.name, type: l.type, measure_key: l.measure_key, qty: Number(l.qty), unit: l.unit,
      ...(l.rounding_mode ? { rounding_mode: l.rounding_mode, source_qty: l.source_qty } : {}),
      quantity: l.quantity == null ? null : Number(l.quantity), qty_text: l.qty_text || null, measure_keys: l.measure_keys || null, // RF-03: raw quantity and the arithmetic behind qty
      unit_cost_cents: l.unit_cost_cents == null ? null : Number(l.unit_cost_cents), cost_cents: l.cost_cents == null ? null : Number(l.cost_cents),
      unit_price_cents: p.ready ? Number(l.unit_price_cents) : null, line_total_cents: p.ready ? Number(l.price_cents) : null,
      supplier: l.supplier ?? null, sku: l.sku ?? null, show: !(e && e.show === false), rate_bp: spec.rate_bp, linked: true,
      tax_bp: e && e.tax_bp != null ? Number(e.tax_bp) : null, coverage: it ? Number(it.coverage) : null, waste_pct: it ? (wasteFor(it, wastePct) ?? Number(it.waste_pct || 0)) : null, // L2: what the grid shows and what was typed
      typed: { coverage: e?.coverage ?? null, waste_pct: e?.waste_pct ?? null, unit_cost_cents: e?.unit_cost_cents ?? null, measure_keys: e?.measure_keys ?? null, qty: ti && ti.qty_override != null ? Number(ti.qty_override) : null },
      ...(l.taxes ? { taxes: l.taxes } : {}), ...(l.category ? { category: l.category } : {}), ...(section ? { section } : {}), // R5a #74 section name; r13 Roofr #47 / #39: frozen named purchase taxes, catalog category
    };
  });
  let ready = !!p.ready; let cost = p.ready ? Number(p.cost_cents) : null; let subtotal = p.ready ? Number(p.price_cents) : null;
  if (spec.mode === 'line') {
    const r = priceLinesByMargin(lines.map(l => ({ ...l, key: String(l.catalog_id) })), { profit_type: spec.pricing, rate_bp: spec.rate_bp, line_edits: spec.line_edits, default_on: spec.default_on !== false });
    if (spec.default_on === false) { const bare = r.lines.filter(l => l.cost_cents != null && l.price_cents == null).length; if (bare) incomplete.push(`${bare} line${bare === 1 ? '' : 's'} with no rate of its own (the default % is off)`); }
    lines = r.lines.map(({ key: _k, price_cents, ...l }) => ({ ...l, line_total_cents: price_cents }));
    ready = !incomplete.length && r.ready;
    cost = ready ? r.cost_cents : null; subtotal = ready ? r.price_cents : null;
  } else for (const l of lines) Object.assign(l, profitOf(l.cost_cents, l.line_total_cents));
  // Roofr lane L2 (RX-w8-20): an adjusted subtotal typed by the estimator replaces the calculated one; COGS stays, so profit and margin follow.
  const adj = ready ? adjustSubtotal(subtotal, cost, spec.subtotal_override_cents) : { subtotal_cents: subtotal, adjustment_cents: 0, calc_subtotal_cents: null };
  subtotal = adj.subtotal_cents;
  let sections = null;
  if (ready) {
    sections = { material_cents: 0, labor_cents: 0, other_cents: 0 };
    for (const l of lines) sections[`${l.type}_cents`] = (sections[`${l.type}_cents`] || 0) + l.line_total_cents;
  }
  return {
    key, label: spec.label, description: spec.description || '', pricing: spec.pricing, rate_bp: spec.rate_bp, mode: spec.mode, extra: spec.extra, copy_of: spec.copy_of,
    min_margin_bp: template.min_margin_bp == null ? null : Number(template.min_margin_bp), band: p.band ?? null,
    lines, skipped: p.skipped || [], sections, incomplete, missing_rate: !!p.missing_rate, ready, ...(ready ? ((p.unquantified || []).length ? { unquantified: unquantifiedOf(p.unquantified) } : {}) : partialOf(lines, spec, p.unquantified || [])), // roof parts: "$X so far, N items need a price" (staff view only; an option that is not ready never has a customer total)
    cost_cents: cost, subtotal_cents: subtotal, gross_profit_cents: ready && cost != null ? subtotal - cost : null, upgrades: spec.upgrades, notice: totals ? null : NO_MEASURE,
    adjustment_cents: adj.adjustment_cents, calc_subtotal_cents: adj.calc_subtotal_cents, subtotal_override_cents: spec.subtotal_override_cents ?? null, tax_override_cents: spec.tax_override_cents ?? null, min_rate_bp: spec.min_rate_bp ?? null, default_on: spec.default_on !== false, min_on: spec.min_on !== false,
  };
}
export const buildOptions = (template, totals, itemsById, wastePct, edits, roundQty = 1) => optionSpecs(template, edits).map(s => buildOption(template, s.key, totals, itemsById, wastePct, edits, roundQty)).filter(Boolean);
// The proposal's own money on top of the template price: discount (dollars, or percent of the subtotal), customer sales
// tax on the discounted subtotal (rate 0 = no tax), total, and the margin on the discounted price.
// The minimum: an option's own (typed in its profit type, margin on price or markup on cost), else the template's minimum margin.
const belowMin = (o, net, margin) => {
  if (o.min_on === false) return false; // RX-w3-32: the Minimum switch is off for this option, so it never flags or blocks Ready to share
  if (o.min_rate_bp != null) {
    const have = o.pricing === 'markup' ? (Number(o.cost_cents) > 0 ? rdiv((net - Number(o.cost_cents)) * 10000, Number(o.cost_cents)) : null) : margin;
    return have != null && have < Number(o.min_rate_bp);
  }
  return margin != null && o.min_margin_bp != null && margin < Number(o.min_margin_bp);
};
export function optionTotals(o, { discount_cents = 0, discount_pct = null, tax_rate_bp = 0 } = {}) {
  const rate = Number(tax_rate_bp) || 0;
  if (!o.ready) return { ...o, discount_cents: null, tax_rate_bp: rate, tax_cents: null, total_cents: null, margin_bp: null, below_min_margin: false };
  const subtotal = Number(o.subtotal_cents);
  const discount = discount_pct != null && discount_pct !== '' ? rdiv(subtotal * Math.round(Number(discount_pct) * 100), 10000) : Number(discount_cents) || 0;
  if (discount > subtotal) fail(400, `Discount ${money(discount)} is larger than the ${o.label} subtotal ${money(subtotal)}`);
  const net = subtotal - discount;
  const taxed = optionTax(o, net, rate); // L2: per-line rates and a typed override; with neither it is net x rate as before
  const tax = taxed.tax_cents;
  // r12 BQ-28: an option priced per square without catalog items has no cost, so no margin (null, never 100%).
  const margin = o.cost_cents == null ? null : net > 0 ? rdiv((net - Number(o.cost_cents)) * 10000, net) : 0;
  return { ...o, discount_cents: discount, tax_rate_bp: rate, tax_cents: tax, total_cents: net + tax, margin_bp: margin, tax_overridden: taxed.overridden, tax_mixed: taxed.mixed, gross_profit_cents: o.cost_cents == null ? null : net - Number(o.cost_cents), below_min_margin: belowMin(o, net, margin) };
}
// r12 BQ-28: per-square pricing for an option, with or without catalog items: price per square x the measured squares
// (the measure attached to the proposal, else the job's Squares). It replaces that option's lines with one line, has no
// cost (so no margin), and goes through optionTotals like any other option, so the discount and the customer sales tax
// (BUG-011) apply exactly once. perSq: { good|better|best: cents per square }.
export const MAX_PER_SQ_CENTS = 10000000;
export function perSqOption(base, key, perCents, squares) {
  const label = base?.label || OPTION_LABELS[key] || key;
  const per = Number(perCents);
  const sq = squares == null || squares === '' ? NaN : Number(squares);
  const common = { key, label, description: base?.description || '', pricing: 'per_sq', rate_bp: null, min_margin_bp: base?.min_margin_bp ?? null, band: null, skipped: [], missing_rate: false, cost_cents: null, per_sq_cents: per, notice: null };
  if (!(sq > 0)) return { ...common, lines: [], sections: null, incomplete: ['no measured squares for per-square pricing (attach a measure or fill in Squares on the job)'], ready: false, subtotal_cents: null, per_sq_squares: null };
  const sqR = Math.round(sq * 100) / 100;
  const subtotal = rdiv(Math.round(sqR * 100) * per, 100);
  const line = { catalog_id: null, name: `${label} roof system, priced per square`, type: 'other', measure_key: 'squares', qty: sqR, unit: 'sq', unit_cost_cents: null, cost_cents: null, unit_price_cents: per, line_total_cents: subtotal, supplier: null, sku: null, show: true, per_sq: true };
  return { ...common, lines: [line], sections: { material_cents: 0, labor_cents: 0, other_cents: subtotal }, incomplete: [], ready: true, subtotal_cents: subtotal, per_sq_squares: sqR };
}
export function perSqOf(input, current) {
  const out = { ...(current || {}) };
  let touched = false;
  const set = (k, v) => {
    touched = true;
    const t = String(v ?? '').trim();
    if (t === '') { delete out[k]; return; }
    const c = centsOf(t, `${OPTION_LABELS[k]} price per square`);
    if (c == null || c <= 0 || c > MAX_PER_SQ_CENTS) fail(400, `${OPTION_LABELS[k]} price per square must be more than $0`);
    out[k] = c;
  };
  let obj = input.per_sq;
  if (typeof obj === 'string' && obj.trim().startsWith('{')) { try { obj = JSON.parse(obj); } catch { fail(400, 'per_sq must be JSON like {"good": "425.00"}'); } }
  if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) { if (!OPTION_KEYS.includes(k)) fail(400, `per_sq: unknown option ${k}`); set(k, v); }
  for (const k of OPTION_KEYS) if (input[`per_sq_${k}`] !== undefined) set(k, input[`per_sq_${k}`]);
  return touched ? (Object.keys(out).length ? out : null) : current || null;
}
// Template options (or the frozen ones) with the per-square options laid over them, in Good / Better / Best order.
export function withPerSq(base, perSq, squares) {
  if (!perSq || !Object.keys(perSq).length) return base;
  const byKey = new Map(base.map(o => [o.key, o]));
  for (const [k, c] of Object.entries(perSq)) byKey.set(k, perSqOption(byKey.get(k), k, c, squares));
  // Lane B: the proposal's own order (template options, then added ones); a per-square option on a key with no lines is appended.
  const order = [...base.map(o => o.key), ...OPTION_KEYS.filter(k => byKey.has(k) && !base.some(o => o.key === k))];
  return order.map(k => byKey.get(k));
}
export const summary = (o) => ({ key: o.key, label: o.label, cost_cents: o.cost_cents, subtotal_cents: o.subtotal_cents, discount_cents: o.discount_cents, tax_rate_bp: o.tax_rate_bp ?? 0, tax_cents: o.tax_cents, total_cents: o.total_cents, margin_bp: o.margin_bp, gross_profit_cents: o.gross_profit_cents ?? null, incomplete: o.incomplete || [], ready: !!o.ready, ...(o.ready ? {} : { partial_cost_cents: o.partial_cost_cents ?? null, partial_price_cents: o.partial_price_cents ?? null, unpriced_count: o.unpriced_count ?? 0 }), below_min_margin: !!o.below_min_margin, notice: o.notice ?? null, pricing: o.pricing ?? null, mode: o.mode ?? 'share', extra: !!o.extra, upgrades: (o.upgrades || []).length, per_sq_cents: o.per_sq_cents ?? null, per_sq_squares: o.per_sq_squares ?? null });

// ---------- Roofr re-audit 2026-10-30, lane B: option edits (RF-04 margins, RF-05 options / upgrades / multi-select) ----------
// field_proposals.option_edits (migration 323) keeps what the editor changed on top of the template, so a reprice (measure
// switch, waste, catalog cost filled in) keeps the edits. Shape: { options: { <key>: { mode, profit_type, rate_bp, label,
// description, copy_of, lines: { <catalog_id>: { rate_bp, linked, show, section } }, upgrades: [ ... ] } } }.
//   mode 'share'  the migration default: the template rate, prices as the proportional share of the option price (templates.js priceOption).
//   mode 'line'   every line priced by its own rate (linked to the option rate by default; templates.js priceLinesByMargin).
// good / better / best come from the template; an extra option ('x' + id) is a copy of one of them with its own label and rate.
export const PRICING_MODES = ['share', 'line'];
const SETTING_KEYS = { show_line_subtotals: 1, show_section_subtotals: 1, expires: 1, offer_financing: 1 }; // customer page and PDF toggles, kept in option_edits.settings
export const MAX_OPTIONS = 12;
export const MAX_UPGRADES = 20;
const EDIT_FIELD = /^oe__([a-z0-9]+)__(mode|profit_type|rate_pct|label|description|subtotal_override|tax_override|min_rate_pct|default_on|min_on)$/;
const EDIT_LINE = /^oe__([a-z0-9]+)__line__(\d+)__(rate_pct|linked|show|section|remove|coverage|waste_pct|unit_cost|qty|mapping|tax_pct|rounding_mode)$/;
const lastOf = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
const flag = (v) => /^(1|true|on|yes)$/i.test(String(lastOf(v) ?? ''));
function rateBpOf(v, profitType, label) {
  const s = String(lastOf(v) ?? '').trim().replace(/%$/, '');
  if (s === '') return null;
  const n = Number(s);
  const bp = Math.round(n * 100);
  const max = profitType === 'markup' ? 100000 : 9999;
  if (!Number.isFinite(n) || bp < 0 || bp > max) fail(400, `${label} must be from 0 to ${profitType === 'markup' ? '1000' : '99.99'}%`);
  return bp;
}
export function editsOf(raw) {
  const v = parse(raw, null);
  const options = v && typeof v === 'object' && v.options && typeof v.options === 'object' ? v.options : {};
  return { options: { ...options }, ...(v && typeof v.settings === 'object' && v.settings ? { settings: { ...v.settings } } : {}) };
}
// The editor's flat fields → edits. A field that is absent keeps the current value; a blank rate clears it (back to the template).
export function editsFromInput(input, current) {
  const base = editsOf(current && current.options ? JSON.stringify(current) : current);
  const keys = Object.keys(input || {}).filter(k => k.startsWith('oe__'));
  if (!keys.length && !Object.keys(input || {}).some(k => k.startsWith('setting__') || k.startsWith('caption__'))) return base;
  const options = { ...base.options };
  const opt = (key) => { if (!options[key]) options[key] = {}; return options[key]; };
  const typesByKey = {};
  for (const k of keys) { const m = EDIT_FIELD.exec(k); if (m && m[2] === 'profit_type') typesByKey[m[1]] = String(lastOf(input[k]) || '').trim().toLowerCase(); }
  for (const k of keys) {
    const f = EDIT_FIELD.exec(k);
    if (f) {
      const [, key, field] = f; const o = opt(key); const v = lastOf(input[k]);
      if (field === 'mode') { const mode = String(v || '').trim().toLowerCase(); if (!PRICING_MODES.includes(mode)) fail(400, 'Pricing mode must be share or line'); o.mode = mode; }
      else if (field === 'profit_type') { const t = String(v || '').trim().toLowerCase(); if (!PROFIT_TYPES.includes(t)) fail(400, 'Profit type must be margin or markup'); o.profit_type = t; }
      else if (field === 'rate_pct') o.rate_bp = rateBpOf(v, typesByKey[key] || o.profit_type || 'margin', typesByKey[key] === 'markup' ? 'Markup' : 'Margin');
      else if (field === 'label') o.label = str(v, { max: 60, label: 'Option label' });
      else if (field === 'description') o.description = str(v, { max: 5000, label: 'Option description' });
      else if (field === 'subtotal_override') { const c = centsValue(v, 'Adjusted subtotal'); if (c == null) delete o.subtotal_override_cents; else o.subtotal_override_cents = c; }
      else if (field === 'tax_override') { const c = centsValue(v, 'Sales tax'); if (c == null) delete o.tax_override_cents; else o.tax_override_cents = c; }
      else if (field === 'default_on') { if (flag(v)) delete o.default_on; else o.default_on = false; } // RX-w3-32: only the off state is stored, so an untouched option reads and prices exactly as before
      else if (field === 'min_on') { if (flag(v)) delete o.min_on; else o.min_on = false; }
      else if (field === 'min_rate_pct') { const bp = rateBpOf(v, typesByKey[key] || o.profit_type || 'margin', 'Minimum'); if (bp == null) delete o.min_rate_bp; else o.min_rate_bp = bp; }
      continue;
    }
    const l = EDIT_LINE.exec(k);
    if (!l) continue;
    const [, key, cid, field] = l; const o = opt(key);
    if (field === 'qty') { // a typed quantity rides on the roof-parts store (parts.qty), the same one the Roof parts panel writes
      const parts = partsOf(o); const n = lineValue('qty', input[k]);
      if (n == null) delete parts.qty[cid]; else parts.qty[cid] = n;
      if (!parts.add.length && !parts.remove.length && !Object.keys(parts.qty).length) delete o.parts; else o.parts = parts;
      continue;
    }
    if (field === 'remove') { // take the line off this option; the Roof parts panel ticks it back
      if (flag(input[k])) { const parts = partsOf(o); if (!parts.remove.includes(Number(cid))) parts.remove.push(Number(cid)); delete parts.qty[cid]; o.parts = parts; }
      continue;
    }
    if (!o.lines) o.lines = {}; else o.lines = { ...o.lines };
    const cur = { rate_bp: null, linked: true, show: true, section: '', ...(o.lines[cid] || {}) };
    if (field === 'rate_pct') cur.rate_bp = rateBpOf(input[k], typesByKey[key] || o.profit_type || 'margin', 'Line margin');
    else if (field === 'linked') cur.linked = flag(input[k]);
    else if (field === 'show') cur.show = flag(input[k]);
    else if (field === 'rounding_mode') {
      const mode = String(lastOf(input[k]) || '').trim();
      if (mode && !ROUNDING_MODES.includes(mode)) fail(400, 'Unknown material quantity rounding mode');
      if (mode) cur.rounding_mode = mode; else delete cur.rounding_mode;
    }
    else if (field === 'section') cur.section = String(lastOf(input[k]) ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    else if (field === 'coverage' || field === 'waste_pct') { const v = lineValue(field, input[k]); if (v == null) delete cur[field]; else cur[field] = v; }
    else if (field === 'unit_cost') { const v = lineValue(field, input[k]); if (v == null) delete cur.unit_cost_cents; else cur.unit_cost_cents = v; }
    else if (field === 'mapping') { const v = lineValue(field, input[k]); if (v == null) delete cur.measure_keys; else cur.measure_keys = v; }
    else if (field === 'tax_pct') { const v = lineValue(field, input[k]); if (v == null) delete cur.tax_bp; else cur.tax_bp = v; }
    o.lines[cid] = cur;
  }
  const settings = { ...(base.settings || {}) };
  for (const sk of Object.keys(SETTING_KEYS)) if (input[`setting__${sk}`] !== undefined) settings[sk] = flag(input[`setting__${sk}`]);
  if (input.setting__expires_days !== undefined) { const n = Number(String(lastOf(input.setting__expires_days)).trim()); if (!Number.isInteger(n) || n < 1 || n > 365) fail(400, 'Days until the proposal expires must be a whole number from 1 to 365'); settings.expires_days = n; }
  // 2026-11-13 offer notes (CRR repairs): blank turns each off. Notes only; no total changes.
  if (input.setting__trip_credit !== undefined) { const c = centsValue(input.setting__trip_credit, 'Trip fee credit'); if (c == null) delete settings.trip_credit_cents; else { if (c <= 0 || c > MAX_TRIP_CREDIT_CENTS) fail(400, 'Trip fee credit must be more than $0 and at most $10,000'); settings.trip_credit_cents = c; } }
  if (input.setting__priority_pct !== undefined) { const s = String(lastOf(input.setting__priority_pct) ?? '').trim().replace(/%$/, ''); if (s === '') delete settings.priority_pct; else { const n = Number(s); if (!Number.isFinite(n) || n <= 0 || n > 100) fail(400, 'Priority scheduling must be a percent more than 0 and at most 100'); settings.priority_pct = Math.round(n * 100) / 100; } }
  if (Object.keys(input || {}).some(k => k.startsWith('caption__'))) { // L3 (RX-w8-08): a caption typed for this proposal, per photo
    const caps = captionsFromInput(input, settings.photo_captions);
    if (Object.keys(caps).length) settings.photo_captions = caps; else delete settings.photo_captions;
  }
  return { options, ...(Object.keys(settings).length ? { settings } : {}) };
}
// Roof parts: the items an option adds to, or takes out of, its template list. option_edits.options[key].parts =
// { add: [catalog ids], remove: [catalog ids], qty: { <catalog id>: typed quantity } }. Added parts price like template items.
export function partsOf(o) {
  const p = o && typeof o.parts === 'object' && o.parts ? o.parts : {};
  const ids = (v) => [...new Set((Array.isArray(v) ? v : []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const qty = {};
  for (const [k, v] of Object.entries(p.qty && typeof p.qty === 'object' ? p.qty : {})) { const n = Number(v); if (/^\d+$/.test(k) && Number.isFinite(n) && n > 0) qty[k] = n; }
  return { add: ids(p.add), remove: ids(p.remove), qty };
}
export function itemsWithParts(tplItems, key, parts) {
  const gone = new Set(parts.remove);
  const kept = tplItems.filter(i => !gone.has(Number(i.catalog_id)));
  const have = new Set(kept.map(i => Number(i.catalog_id)));
  const added = parts.add.filter(id => !have.has(id) && !gone.has(id)).map((id, n) => ({ id: -id, option: key, catalog_id: id, qty_override: null, sort: 100000 + n, section: '', picked: true }));
  return [...kept, ...added].map(i => (parts.qty[String(i.catalog_id)] != null ? { ...i, qty_override: parts.qty[String(i.catalog_id)] } : i));
}
export const partIdsOf = (edits) => [...new Set(Object.values(editsOf(edits && edits.options ? JSON.stringify(edits) : edits).options).flatMap(o => partsOf(o).add))];
// The options this proposal prices, in order: the template options that have items, then the extra ones (added order).
export function optionSpecs(template, edits) {
  const e = editsOf(edits && edits.options ? JSON.stringify(edits) : edits);
  const base = TEMPLATE_OPTIONS.filter(k => (template.items || []).some(i => i.option === k) || partsOf(e.options[k]).add.length).map(k => {
    const t = template.options?.[k] || { label: OPTION_LABELS[k], pricing: 'margin', rate_bp: null, description: '' };
    const o = e.options[k] || {};
    const mode = PRICING_MODES.includes(o.mode) ? o.mode : (o.rate_bp != null || o.profit_type || (o.lines && Object.keys(o.lines).length) ? 'line' : 'share');
    const tpl = (template.items || []).filter(i => i.option === k);
    return {
      key: k, extra: false, copy_of: null, label: o.label || t.label || OPTION_LABELS[k], description: o.description ?? t.description ?? '',
      pricing: mode === 'line' ? (o.profit_type || t.pricing || 'margin') : (t.pricing || 'margin'), rate_bp: mode === 'line' ? (o.rate_bp ?? (t.rate_bp == null ? null : Number(t.rate_bp))) : (t.rate_bp == null ? null : Number(t.rate_bp)),
      mode, line_edits: o.lines || {}, upgrades: Array.isArray(o.upgrades) ? o.upgrades : [], tpl_items: tpl, items: itemsWithParts(tpl, k, partsOf(o)),
      subtotal_override_cents: o.subtotal_override_cents ?? null, tax_override_cents: o.tax_override_cents ?? null, min_rate_bp: o.min_rate_bp ?? null,
      default_on: o.default_on !== false, min_on: o.min_on !== false,
    };
  });
  const extras = Object.entries(e.options).filter(([k, o]) => k.startsWith('x') && o && o.copy_of).map(([k, o]) => {
    const src = base.find(b => b.key === o.copy_of);
    return {
      key: k, extra: true, copy_of: o.copy_of, label: o.label || `Option ${k}`, description: o.description || '', pricing: o.profit_type || src?.pricing || 'margin', rate_bp: o.rate_bp ?? null,
      mode: 'line', line_edits: o.lines || {}, upgrades: Array.isArray(o.upgrades) ? o.upgrades : [], tpl_items: src ? src.tpl_items : [], items: src ? itemsWithParts(src.tpl_items, k, partsOf(o)) : [],
      subtotal_override_cents: o.subtotal_override_cents ?? null, tax_override_cents: o.tax_override_cents ?? null, min_rate_bp: o.min_rate_bp ?? null,
      default_on: o.default_on !== false, min_on: o.min_on !== false,
    };
  });
  return [...base, ...extras];
}
// Ticking and unticking roof parts on one option (the "Roof parts" panel). ticked: the catalog ids left ticked; activeIds: every
// live catalog item the panel listed (only those can change; an archived item already on the option stays where it is).
export function applyPicks(edits, template, key, ticked, activeIds) {
  const e = editsOf(edits && edits.options ? JSON.stringify(edits) : edits);
  const cur = optionSpecs(template, e).find(s => s.key === key) || (TEMPLATE_OPTIONS.includes(key) ? { items: [], tpl_items: [] } : null);
  if (!cur) fail(400, `Pick one of this proposal's options: ${optionSpecs(template, e).map(s => s.key).join(', ')}`);
  const o = { ...(e.options[key] || {}) };
  const parts = partsOf(o);
  const add = new Set(parts.add); const gone = new Set(parts.remove); const qty = { ...parts.qty };
  const tpl = new Set(cur.tpl_items.map(i => Number(i.catalog_id)));
  const have = new Set(cur.items.map(i => Number(i.catalog_id)));
  for (const id of activeIds) {
    const want = ticked.has(id);
    if (want && !have.has(id)) { gone.delete(id); if (!tpl.has(id)) add.add(id); }
    else if (!want && have.has(id)) { if (add.has(id)) add.delete(id); else gone.add(id); delete qty[String(id)]; }
  }
  if (!add.size && !gone.size && !Object.keys(qty).length) delete o.parts; else o.parts = { add: [...add], remove: [...gone], qty };
  const options = { ...e.options };
  if (Object.keys(o).length) options[key] = o; else delete options[key];
  return { options };
}
// A typed quantity for one line of an option (blank clears it back to the measured quantity).
export function setPartQtyEdit(edits, template, key, catalogId, raw) {
  const e = editsOf(edits && edits.options ? JSON.stringify(edits) : edits);
  const spec = optionSpecs(template, e).find(s => s.key === key);
  if (!spec) fail(400, "Pick one of this proposal's options");
  const id = idOf(catalogId, 'Catalog item');
  if (!spec.items.some(i => Number(i.catalog_id) === id)) fail(404, 'That item is not on this option');
  const o = { ...(e.options[key] || {}) };
  const parts = partsOf(o);
  const t = String(raw ?? '').trim();
  if (t === '') delete parts.qty[String(id)];
  else {
    const n = Math.round(Number(t.replace(/,/g, '')) * 1000) / 1000;
    if (!Number.isFinite(n) || n <= 0 || n > 1000000) fail(400, 'Quantity must be a number more than 0');
    parts.qty[String(id)] = n;
  }
  if (!parts.add.length && !parts.remove.length && !Object.keys(parts.qty).length) delete o.parts; else o.parts = parts;
  const options = { ...e.options };
  if (Object.keys(o).length) options[key] = o; else delete options[key];
  return { options };
}
export function addOptionEdit(edits, template, input = {}) {
  const e = editsOf(edits && edits.options ? JSON.stringify(edits) : edits);
  const specs = optionSpecs(template, e);
  if (specs.length >= MAX_OPTIONS) fail(400, `A proposal holds at most ${MAX_OPTIONS} options`);
  const label = str(input.label, { max: 60, label: 'Option label' });
  if (!label) fail(400, 'Give the new option a label');
  const copy = String(input.copy_of ?? '').trim();
  const src = specs.find(s => s.key === copy && !s.extra);
  if (!src) fail(400, `Copy from one of this proposal's template options: ${specs.filter(s => !s.extra).map(s => s.key).join(', ')}`);
  const profit = input.profit_type == null || input.profit_type === '' ? src.pricing : String(input.profit_type).trim().toLowerCase();
  if (!PROFIT_TYPES.includes(profit)) fail(400, 'Profit type must be margin or markup');
  const rate = input.rate_pct !== undefined ? rateBpOf(input.rate_pct, profit, profit === 'markup' ? 'Markup' : 'Margin') : input.rate_bp !== undefined && input.rate_bp !== '' ? Number(input.rate_bp) : src.rate_bp;
  const n = Math.max(0, ...Object.keys(e.options).filter(k => /^x\d+$/.test(k)).map(k => Number(k.slice(1)))) + 1;
  const key = `x${n}`;
  const min = input.min_rate_pct !== undefined && String(input.min_rate_pct).trim() !== '' ? rateBpOf(input.min_rate_pct, profit, 'Minimum') : input.min_rate_bp != null ? Number(input.min_rate_bp) : null;
  return { ...(e.settings ? { settings: e.settings } : {}), options: { ...e.options, [key]: { copy_of: copy, label, ...(min != null ? { min_rate_bp: min } : {}), description: str(input.description, { max: 5000, label: 'Description' }), profit_type: profit, rate_bp: rate, mode: 'line', lines: {}, upgrades: [] } } };
}
// Roofr lane L2 (RX-w3-29): duplicate any option, an added one too. The copy keeps the source's line edits, typed quantities,
// removed parts, upgrades (fresh ids), rate and adjusted subtotal; it is priced like every added option (rate per line).
export function duplicateOptionEdit(edits, template, input = {}) {
  const e = editsOf(edits && edits.options ? JSON.stringify(edits) : edits);
  const specs = optionSpecs(template, e);
  if (specs.length >= MAX_OPTIONS) fail(400, `A proposal holds at most ${MAX_OPTIONS} options`);
  const src = specs.find(s => s.key === String(input.option ?? input.source ?? '').trim());
  if (!src) fail(400, `Pick the option to duplicate: ${specs.map(s => s.key).join(', ')}`);
  const so = JSON.parse(JSON.stringify(e.options[src.key] || {}));
  const label = str(input.label, { max: 60, label: 'Option label' }) || `${src.label} copy`.slice(0, 60);
  const n = Math.max(0, ...Object.keys(e.options).filter(k => /^x\d+$/.test(k)).map(k => Number(k.slice(1)))) + 1;
  const key = `x${n}`;
  const copy = { ...so, copy_of: src.extra ? src.copy_of : src.key, label, mode: 'line', profit_type: src.pricing, rate_bp: src.rate_bp, lines: so.lines || {}, upgrades: (Array.isArray(so.upgrades) ? so.upgrades : []).map(u => ({ ...u, id: uid() })) };
  return { ...(e.settings ? { settings: e.settings } : {}), options: { ...e.options, [key]: copy } };
}
export function removeOptionEdit(edits, key) {
  const e = editsOf(edits && edits.options ? JSON.stringify(edits) : edits);
  if (!/^x\d+$/.test(String(key)) || !e.options[key]) fail(400, 'Only an added option can be removed; Good, Better and Best are priced from the template');
  const options = { ...e.options }; delete options[key];
  return { options };
}
// Upgrades: optional add-on lines the customer can tick on the proposal page. Their own price; default on or off.
const uid = () => `u${crypto.randomBytes(5).toString('hex')}`;
export function upgradeOf(input = {}) {
  const name = str(input.name, { max: 120, label: 'Upgrade name' });
  if (!name) fail(400, 'Give the upgrade a name');
  const price = input.price_cents != null && input.price_cents !== '' ? Number(input.price_cents) : centsOf(input.price, 'Upgrade price');
  if (price == null || !Number.isSafeInteger(price) || price <= 0 || price > MAX_PER_SQ_CENTS) fail(400, 'Upgrade price must be more than $0');
  const cost = input.cost_cents != null && input.cost_cents !== '' ? Number(input.cost_cents) : input.cost == null || String(input.cost).trim() === '' ? null : centsOf(input.cost, 'Upgrade cost');
  if (cost != null && (!Number.isSafeInteger(cost) || cost < 0)) fail(400, 'Upgrade cost must be $0 or more');
  return { id: /^u[a-z0-9]{6,}$/.test(String(input.id || '')) ? String(input.id) : uid(), name, description: str(input.description, { max: 1000, label: 'Upgrade description' }), price_cents: price, cost_cents: cost, default_on: input.default_on === undefined ? false : flag(input.default_on) };
}
export function addUpgradeEdit(edits, key, input) {
  const e = editsOf(edits && edits.options ? JSON.stringify(edits) : edits);
  const o = { ...(e.options[key] || {}) };
  const list = Array.isArray(o.upgrades) ? [...o.upgrades] : [];
  if (list.length >= MAX_UPGRADES) fail(400, `An option holds at most ${MAX_UPGRADES} upgrades`);
  list.push(upgradeOf(input));
  return { options: { ...e.options, [key]: { ...o, upgrades: list } } };
}
export function removeUpgradeEdit(edits, key, upgradeId) {
  const e = editsOf(edits && edits.options ? JSON.stringify(edits) : edits);
  const o = { ...(e.options[key] || {}) };
  const list = (Array.isArray(o.upgrades) ? o.upgrades : []).filter(u => u.id !== String(upgradeId));
  return { options: { ...e.options, [key]: { ...o, upgrades: list } } };
}
// The selected upgrades of a priced option. selectedIds null = the defaults. Sales tax at the option rate; no discount.
export function upgradeTotals(option, selectedIds = null) {
  const all = Array.isArray(option?.upgrades) ? option.upgrades : [];
  const want = selectedIds == null ? null : new Set((Array.isArray(selectedIds) ? selectedIds : String(selectedIds).split(/[\s,]+/)).map(String).filter(Boolean));
  const selected = all.filter(u => (want ? want.has(String(u.id)) : !!u.default_on));
  const cents = selected.reduce((a, u) => a + Number(u.price_cents), 0);
  const tax = rdiv(cents * (Number(option?.tax_rate_bp) || 0), 10000);
  return { selected, upgrades_cents: cents, upgrades_tax_cents: tax, total_cents: (Number(option?.total_cents) || 0) + cents + tax };
}
// The option keys the customer picked: one (single) or several (multi-select), in proposal order, deduplicated.
export function pickedOptions(options, input = {}, multi = false) {
  const raw = input.options != null && input.options !== '' ? input.options : input.option;
  const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,]+/)).map(String).map(s => s.trim()).filter(Boolean);
  const keys = options.map(o => o.key).filter(k => list.includes(k));
  const unknown = list.filter(k => !options.some(o => o.key === k));
  if (unknown.length) fail(400, 'Unknown option');
  if (!keys.length) fail(400, multi ? 'Pick at least one option' : 'Pick an option');
  if (!multi && keys.length > 1) fail(400, 'Pick one option');
  return keys;
}
// The upgrade ids the customer ticked, per chosen option. raw undefined = the defaults; a list (even empty) is the selection.
// Ids may come as "id" or "<option key>:<id>"; an id is matched to the option that owns it.
export function upgradesPicked(options, keys, raw) {
  if (raw === undefined || raw === null) return {};
  const ids = (Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/)).map(String).map(s => s.trim()).filter(Boolean).map(s => (s.includes(':') ? s.split(':').pop() : s));
  const out = {};
  for (const k of keys) { const o = options.find(x => x.key === k); out[k] = (o?.upgrades || []).filter(u => ids.includes(String(u.id))).map(u => String(u.id)); }
  return out;
}
// The chosen options with their upgrades, added up. upgradesByKey: { <option key>: [upgrade ids] } (absent = that option's defaults).
export function chosenSummary(options, keys, upgradesByKey = {}) {
  const parts = keys.map(k => {
    const o = options.find(x => x.key === k);
    if (!o) fail(400, 'Unknown option');
    if (!o.ready) fail(400, `${o.label} is not priced yet`);
    const up = upgradeTotals(o, upgradesByKey && upgradesByKey[k] !== undefined ? upgradesByKey[k] : null);
    return { key: k, label: o.label, option: o, upgrades: up, total_cents: up.total_cents, subtotal_cents: Number(o.subtotal_cents) + up.upgrades_cents, discount_cents: Number(o.discount_cents) || 0, tax_cents: (Number(o.tax_cents) || 0) + up.upgrades_tax_cents, tax_rate_bp: Number(o.tax_rate_bp) || 0 };
  });
  return { keys, label: parts.map(p => p.label).join(' + '), parts, total_cents: parts.reduce((a, p) => a + p.total_cents, 0), subtotal_cents: parts.reduce((a, p) => a + p.subtotal_cents, 0), discount_cents: parts.reduce((a, p) => a + p.discount_cents, 0), tax_cents: parts.reduce((a, p) => a + p.tax_cents, 0), cost_cents: parts.every(p => p.option.cost_cents != null) ? parts.reduce((a, p) => a + Number(p.option.cost_cents) + p.upgrades.selected.reduce((b, u) => b + (Number(u.cost_cents) || 0), 0), 0) : null };
}
// RF-06: a measure switch or typed measurements replace every mapped quantity; the user confirms first (checkbox or dialog).
export const REPLACE_CONFIRM = 'This replaces every mapped quantity on this proposal with the new measurements and cannot be undone. Tick "Replace the quantities" to go ahead.';
export function needsReplaceConfirm({ measureChanged = false, manualTyped = false, confirmed = false } = {}) {
  if (!measureChanged && !manualTyped) return null;
  return flag(confirmed) ? null : REPLACE_CONFIRM;
}
// Typed measurements on the proposal (fields mt_<measure key>, mt_pitch): the same shape a measure's totals have.
export function manualTotalsOf(input = {}) {
  const src = {};
  let any = false;
  for (const k of PREVIEW_KEYS) { const v = input[`mt_${k}`]; if (v != null && String(lastOf(v)).trim() !== '') { src[k] = lastOf(v); any = true; } }
  if (!any) return null;
  const t = totalsFromInput(src);
  return t ? { ...t, typed: true } : null;
}

// ---------- RF-12: send by email or text, and the status flow ----------
export const SEND_CHANNELS = ['email', 'sms'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const e164 = (raw) => {
  const d = String(raw || '').replace(/[^\d+]/g, ''); const digits = d.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return d.startsWith('+') && digits.length >= 8 && digits.length <= 15 ? `+${digits}` : '';
};
// Which channels this proposal's customer can be reached on, and what is missing for the other.
export function sendChannels(view) {
  const email = String(view?.job?.customer_email || '').trim().toLowerCase();
  const phone = e164(view?.job?.customer_phone);
  return {
    email: EMAIL_RE.test(email) ? { ok: true, to: email, why: null } : { ok: false, to: null, why: 'This customer has no email address on file. Add one on the Job page, then send.' },
    sms: phone ? { ok: true, to: phone, why: null } : { ok: false, to: null, why: 'This customer has no mobile number on file. Add one on the Job page, then send.' },
  };
}
// The status flow. An event that does not apply to the current status leaves it alone (a second open, a resend) unless it
// is impossible (signing a draft, anything after a final status), which is a 409.
export const FLOW = {
  draft: { ready: 'sent' },
  sent: { viewed: 'viewed', signed: 'signed', cosigned: 'partially_signed', declined: 'declined', expired: 'expired', ready: 'sent' },
  viewed: { signed: 'signed', cosigned: 'partially_signed', declined: 'declined', expired: 'expired', viewed: 'viewed', ready: 'viewed' },
  partially_signed: { signed: 'signed', expired: 'expired', viewed: 'partially_signed', ready: 'partially_signed' },
  signed: { viewed: 'signed', ready: 'signed' },
  declined: { viewed: 'declined', ready: 'declined' },
  expired: { viewed: 'expired', ready: 'expired' },
};
const EVENTS = ['ready', 'viewed', 'cosigned', 'signed', 'declined', 'expired'];
export function nextStatus(from, event) {
  if (!EVENTS.includes(event)) fail(400, `Unknown proposal event: ${event}`);
  const row = FLOW[from];
  if (!row) fail(400, `Unknown proposal status: ${from}`);
  const to = row[event];
  if (!to) fail(409, `A ${from.replace('_', ' ')} proposal cannot be ${event === 'ready' ? 'made ready' : event}`);
  return to;
}
// The Share panel's timeline: draft → sent → viewed → signed (or declined / expired), each with its time, plus every
// email or text sent (listed under "sent" with the delivery status crm_messages reports).
export function deliveryTimeline(view, sends = []) {
  const final = view.status === 'declined' ? 'declined' : view.status === 'expired' ? 'expired' : 'signed';
  const at = { draft: view.created_at ?? null, sent: view.sent_at ?? null, viewed: view.viewed_at ?? null, signed: view.signed_at ?? null, declined: view.declined_at ?? null, expired: view.expires_at ?? null };
  const order = ['draft', 'sent', 'viewed', 'partially_signed', 'signed', 'declined', 'expired'];
  const reached = (s) => order.indexOf(view.status) >= order.indexOf(s) || (s === 'viewed' && !!view.viewed_at) || (s === 'sent' && !!view.sent_at);
  const list = (sends || []).map(s => ({ id: s.id, channel: s.channel, destination: s.destination, at: s.created_at ?? null, status: s.status || 'queued', blocked_reason: s.blocked_reason || '' }));
  return ['draft', 'sent', 'viewed', final].map(state => ({
    state, done: state === final ? view.status === final : reached(state) && (state !== 'viewed' || !!view.viewed_at || ['viewed', 'partially_signed', 'signed'].includes(view.status)),
    at: at[state] && (state === final ? view.status === final : true) ? at[state] : null, sends: state === 'sent' ? list : [],
  }));
}

// ---------- rows ----------
// Template + catalog for pricing, read with plain reads before the transaction. null when the template no longer exists.
async function templateFor(scope, templateId) {
  if (!templateId) return null;
  try {
    const template = await readProposalTemplate(scope, templateId);
    return { template, itemsById: await itemsByIdFor(scope, template) };
  } catch (e) { if (e.statusCode === 404) return null; throw e; }
}
export async function ownedJob(db, scope, jobId, lock = false) {
  const row = await db.get(`SELECT j.*, c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone, c.company AS customer_company
    FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.id=? AND j.workspace_id=? AND j.project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  await requireJobAccess(scope, row.id); // r11 (PR #113 review): assigned-only roles reach only their jobs
  if (row.archived_at) fail(409, 'This job is archived.');
  return row;
}
export async function lockProposal(db, scope, id, { allowTrashed = false } = {}) {
  const row = await db.get('SELECT * FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Proposal not found');
  await requireJobAccess(scope, row.job_id, 'Proposal not found'); // r11 (PR #113 review): send/update/change orders on an unassigned job are a 404
  // Proposal Trash (915): a trashed proposal is read-only until restored, the job-trash rule. The trash
  // lane itself (trash / restore / purge in proposal-lists.js) opts in with allowTrashed.
  if (row.deleted_at && !allowTrashed) fail(409, 'This proposal is in the trash. Restore it first.');
  return row;
}
export function checkRevision(row, input) {
  if (input.revision != null && input.revision !== '' && Number(input.revision) !== Number(row.revision)) fail(409, 'This proposal changed. Refresh before saving.');
}
// The job's insurance claim as merge-tag values; empty strings when there is no claim (the tag then stays as typed).
async function insuranceCtx(db, scope, jobId) {
  const r = await db.get('SELECT carrier, policy_number, claim_number, adjuster_name FROM field_job_insurance WHERE job_id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]).catch(() => null);
  return r ? { insurance_carrier: r.carrier || '', policy_number: r.policy_number || '', claim_number: r.claim_number || '', adjuster_name: r.adjuster_name || '' } : {};
}
function tagCtx(job, totals) {
  const name = String(job.customer_name || '').trim(); const parts = name.split(/\s+/).filter(Boolean);
  const squares = totals?.squares != null ? totals.squares : job.squares == null ? '' : Number(job.squares);
  return { customer: name, first_name: parts[0] || '', last_name: parts.slice(1).join(' '), address: job.address || '', squares: String(squares), job_id: job.job_code, company: job.company || job.customer_company || '', today: businessDay().date };
}
const boolOf = (v, fb) => (v === undefined ? fb : v === true || v === 1 || /^(1|true|on|yes)$/i.test(String(Array.isArray(v) ? v[v.length - 1] : v)) ? 1 : 0);
function pctOf(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).trim().replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 100) fail(400, 'Discount percent must be between 0 and 100');
  return Math.round(n * 100) / 100;
}
// Roofr lane 1: the proposal's waste %, 0 to 100 with two places. Blank = none (each item keeps its own waste).
export function wasteOf(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).trim().replace(/%$/, ''));
  if (!Number.isFinite(n) || n < 0 || n > 100) fail(400, 'Waste must be between 0 and 100 percent');
  return Math.round(n * 100) / 100;
}
const RECOMMENDED = /^recommended$/i;
const wasteOfMeasure = m => (m && m.waste_pct_recommended != null ? Number(m.waste_pct_recommended) : null);
// Customer sales tax: tax_rate_bp (whole basis points) or tax_pct (percent, blank = 0). 0 to 25 %.
function taxBpOf(input, fallback) {
  let bp = fallback;
  if (input.tax_rate_bp !== undefined && String(input.tax_rate_bp).trim() !== '') bp = Number(input.tax_rate_bp);
  else if (input.tax_pct !== undefined) bp = String(input.tax_pct).trim() === '' ? 0 : Math.round(Number(String(input.tax_pct).trim().replace(/%$/, '')) * 100);
  if (!Number.isInteger(bp) || bp < 0 || bp > MAX_TAX_BP) fail(400, 'Sales tax must be from 0 to 25%');
  return bp;
}
// The project's default customer sales tax for a new proposal, in basis points: crm_payment_settings.tax_rate_bp (where
// the default named tax rate of migration 109 is mirrored, and what new CRM estimates/invoices start from), else the
// default, unarchived crm_tax_rates row, else 0. Out-of-range values fall back to 0 instead of failing the create.
export async function defaultTaxBp(db, scope) {
  const get = (sql, args) => (db?.get ? db.get(sql, args) : one(sql, args)).catch(() => null);
  const s = await get('SELECT tax_rate_bp FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  let bp = s && s.tax_rate_bp != null ? Number(s.tax_rate_bp) : null;
  if (bp == null) {
    const r = await get('SELECT rate_bp FROM crm_tax_rates WHERE project_id=? AND workspace_id=? AND is_default=1 AND archived_at IS NULL ORDER BY id LIMIT 1', [scope.projectId, scope.workspaceId]);
    bp = r ? Number(r.rate_bp) : 0;
  }
  return Number.isInteger(bp) && bp >= 0 && bp <= MAX_TAX_BP ? bp : 0;
}
function idList(v, label) {
  if (v == null || v === '') return null;
  const arr = Array.isArray(v) ? v : String(v).split(/[\s,]+/).filter(Boolean);
  const ids = [...new Set(arr.map(x => idOf(x, label)))];
  if (ids.length > 30) fail(400, `${label}: at most 30`);
  return ids;
}

// crm_documents.field_job_id comes from the JobNimbus lane (migration 104, on main since #70). createProposal writes it in
// the same INSERT, so the proposal lists on the job's Estimates & invoices tab (boards.documentsForJob) and follows a job
// merge (jobs-org.js). The column check stays as a harmless guard for a database that has not run 104 yet: checked once
// per process, never an error, and without the column the INSERT simply omits it.
let fieldJobIdColumn = null;
export function hasFieldJobIdColumn() {
  if (!fieldJobIdColumn) {
    fieldJobIdColumn = one("SELECT 1 AS x FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_documents' AND column_name='field_job_id'")
      .then(r => !!r).catch(() => false);
  }
  return fieldJobIdColumn;
}
export function resetSchemaCache() { fieldJobIdColumn = null; }
// ---------- create / update ----------
// The insert half of createProposal, inside a caller's transaction (Concierge Plan A prices a request's catalog repairs
// into one proposal in the same commit as the request's change). options are already priced (optionTotals); job comes
// from ownedJob (customer columns joined). Returns the proposal id and its crm_documents row.
export async function insertProposal(db, scope, job, { template, options, taxBp, measure = null, totals = null, title = null, wastePct = null, roundQty = 1, optionEdits = null, multiSelect = false }) {
  if (!job.contact_id) fail(400, 'This job has no customer. Add one on the Job page first.');
  await checkProposalOptions(db, scope, job.id, options);
  const ctx = tagCtx(job, totals);
  Object.assign(ctx, await insuranceCtx(db, scope, job.id)); // Roofr lane H (RX-w3-25): {{insurance_carrier}}, {{claim_number}} ...
  const linkJob = await hasFieldJobIdColumn();
  const doc = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, contact_id, opportunity_id${linkJob ? ', field_job_id' : ''}, title, currency, tax_rate_bp, terms, public_token, created_by) VALUES (?,?,?,?,?${linkJob ? ',?' : ''},?,'USD',?,'',?,?)`,
    [scope.workspaceId, scope.projectId, KIND, job.contact_id, job.opportunity_id ?? null, ...(linkJob ? [job.id] : []), String(title || `${template.name} - ${job.job_code}`).slice(0, 160), taxBp, null, scope.userId ?? null]);
  const r = await db.run(`INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, measure_id, template_id, template_name, options, measure_totals, tax_rate_bp, show_qty, show_unit_price, cover_photo_id, attach_report, intro, terms, warranty, waste_pct, round_qty, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  [scope.workspaceId, scope.projectId, doc.insertId, job.id, measure?.id ?? null, template.id, template.name, JSON.stringify(options), totals ? JSON.stringify(totals) : null, taxBp,
    Number(template.show_qty) ? 1 : 0, Number(template.show_unit_price) ? 1 : 0, template.cover_photo_id ?? null, measure ? 1 : 0,
    renderTags(template.intro || '', ctx), renderTags(template.terms || '', ctx), renderTags(template.warranty || '', ctx), wastePct, Number(roundQty) ? 1 : 0, scope.userId ?? null]);
  if (template.sections || template.cover_layout || template.cover_title) { // Roofr lane H: the template's sections and cover come with it; text sections get their fields filled in
    const list = resolveSections(template.sections).filter(sec => sec.type !== 'pdf').map(sec => (sec.type === 'text' ? { ...sec, content: renderTags(sec.content || '', ctx) } : sec));
    await db.run('UPDATE field_proposals SET sections=?, cover_layout=?, cover_title=? WHERE id=? AND workspace_id=? AND project_id=?', [template.sections ? JSON.stringify(list) : null, template.cover_layout ?? null, template.cover_title ? renderTags(template.cover_title, ctx) : null, r.insertId, scope.workspaceId, scope.projectId]);
  }
  if (optionEdits) await db.run('UPDATE field_proposals SET option_edits=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(optionEdits), r.insertId, scope.workspaceId, scope.projectId]); // Roofr L2 (RX-w3-29/30/32): the template's added options, upgrades and profit switches start as the proposal's own edits
  if (multiSelect) await db.run('UPDATE field_proposals SET multi_select=1 WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, scope.workspaceId, scope.projectId]); // RX-w3-33: the template lets the customer choose more than one option
  if (template.file_document_ids) {
    const { templateFileIds, resolveTemplateFile } = await import('./template-files.js');
    const { documentBytes } = await import('./documents.js');
    const { can } = await import('./team.js');
    if (!(await can(scope, 'documents.view'))) fail(403, 'This template includes project files. Viewing them requires documents.view.');
    const photos = [];
    const attachments = [];
    for (const id of templateFileIds(template.file_document_ids)) {
      const doc = await resolveTemplateFile(db, scope, id);
      if (doc.mime === 'application/pdf') {
        const buffer = await documentBytes(doc);
        if (!buffer) fail(409, 'A selected project PDF is unavailable.');
        const file = await checkedAttachment({ attachment: { filename: doc.name, buffer } });
        attachments.push(file);
      } else {
        await checkPhotoDocument(doc);
        photos.push(id);
      }
    }
    for (const file of attachments) await insertAttachment(db, scope, { id: r.insertId, job_id: job.id }, file, false);
    if (photos.length) await db.run('UPDATE field_proposals SET option_edits=? WHERE id=? AND workspace_id=? AND project_id=?',
      [editsWith(optionEdits, photos), r.insertId, scope.workspaceId, scope.projectId]);
  }
  await stampNewProposal(db, scope, r.insertId, job.id); // RX-w3-38: remembers whether company representative signatures were on, and whose
  await writeLog(db, scope, job.id, KIND, `Proposal #${r.insertId} drafted from template "${template.name}"${measure ? ` with measure #${measure.id}` : ' without a measure'}`);
  await activity(db, scope, 'field.proposal.created', r.insertId, job.job_code);
  return { id: r.insertId, document_id: doc.insertId };
}
export async function createProposal(scope, input) {
  // No-template path (owner ask, Dec 14): a job is required, a template is not. A blank draft starts with one
  // empty option the builder fills in; template_id stays NULL and the name says so, so lists never imply a
  // template was used.
  if (input.template_id == null || input.template_id === '' || String(input.template_id) === '0') {
    const measure = input.measure_id != null && input.measure_id !== '' ? await readMeasure(scope, input.measure_id) : null;
    if (measure?.source === 'plan') fail(400, 'A plan takeoff has no roof totals; pick a roof measure.');
    const totals = measure ? parse(measure.totals, {}) : null;
    const wastePct = input.waste_pct === undefined ? null : RECOMMENDED.test(String(input.waste_pct).trim()) ? wasteOfMeasure(measure) : wasteOf(input.waste_pct);
    const template = { id: null, name: 'Blank (no template)', show_qty: 1, show_unit_price: 1, cover_photo_id: null, intro: '', terms: '', warranty: '', sections: null, cover_layout: null, cover_title: null, file_document_ids: null };
    const empty = { key: 'good', label: 'Proposed scope', description: '', pricing: 'margin', rate_bp: null, min_margin_bp: null, band: null, lines: [], skipped: [], sections: null, incomplete: [], missing_rate: false, ready: false, cost_cents: null, subtotal_cents: null, notice: null };
    return tx(async db => {
      const taxBp = taxBpOf(input, await defaultTaxBp(db, scope));
      const options = [optionTotals(empty, { tax_rate_bp: taxBp })];
      const job = await ownedJob(db, scope, input.job_id);
      if (!job.contact_id) fail(400, 'This job has no customer. Add one on the Job page first.');
      if (measure && Number(measure.job_id) !== Number(job.id)) fail(400, 'That measure belongs to another job');
      const made = await insertProposal(db, scope, job, { template, options, taxBp, measure, totals, wastePct, roundQty: 1, optionEdits: null, multiSelect: false });
      return { id: made.id, document_id: made.document_id, job_id: Number(job.id), tax_rate_bp: taxBp, waste_pct: wastePct, round_qty: 1, options: options.map(o => ({ key: o.key, total_cents: o.total_cents, incomplete: o.incomplete })), blank: true };
    });
  }
  const t = await templateFor(scope, idOf(input.template_id, 'Template'));
  if (!t || !Number(t.template.active)) fail(404, 'Template not found');
  const measure = input.measure_id != null && input.measure_id !== '' ? await readMeasure(scope, input.measure_id) : null;
  if (measure?.source === 'plan') fail(400, 'A plan takeoff has no roof totals; pick a roof measure.');
  const totals = measure ? parse(measure.totals, {}) : null;
  // Marcos 11/01: waste is typed. Blank = each item keeps its own; the measure's recommended % applies only when asked for ("recommended").
  const wastePct = input.waste_pct === undefined ? null : RECOMMENDED.test(String(input.waste_pct).trim()) ? wasteOfMeasure(measure) : wasteOf(input.waste_pct);
  const tplSettings = templateSettingsOf(t.template.option_defaults); // RX-w3-33: the template's estimate settings (rounding on, one option at a time, unless the template says otherwise)
  const roundQty = boolOf(input.round_qty, tplSettings.round_qty ? 1 : 0); // RF-03: "Round quantities", on unless told otherwise
  const seed = seedEditsFromTemplate(t.template); // null for a template with no added options, upgrades or profit switches: priced and stored exactly as before
  const built = buildOptions(t.template, totals, t.itemsById, wastePct, seed, roundQty);
  if (!built.length) fail(400, 'This template has no items in any option');
  const template = t.template;
  return tx(async db => {
    // BUG-011: the project's sales tax applies from the first draft (a typed tax_pct / tax_rate_bp on create wins).
    const taxBp = taxBpOf(input, await defaultTaxBp(db, scope));
    const options = built.map(o => optionTotals(o, { tax_rate_bp: taxBp }));
    const job = await ownedJob(db, scope, input.job_id);
    if (!job.contact_id) fail(400, 'This job has no customer. Add one on the Job page first.');
    if (measure && Number(measure.job_id) !== Number(job.id)) fail(400, 'That measure belongs to another job');
    const made = await insertProposal(db, scope, job, { template, options, taxBp, measure, totals, wastePct, roundQty, optionEdits: seed, multiSelect: !!tplSettings.multi_select });
    return { id: made.id, document_id: made.document_id, job_id: Number(job.id), tax_rate_bp: taxBp, waste_pct: wastePct, round_qty: roundQty, options: options.map(o => ({ key: o.key, total_cents: o.total_cents, incomplete: o.incomplete })) };
  });
}

// RX-w8-01: the co-signer search (name, email, phone or company; contacts of this workspace and project only; 2+ characters).
export async function searchCosigners(scope, term) {
  if (String(term || '').trim().length < 2) return [];
  return searchJobCustomers(scope, term);
}
// RX-w8-01: the co-signer card. An existing contact of this workspace and project (cosigner_contact_id), or a new contact
// made from a name + email (+ phone) (cosigner_new_name / _email / _phone), or the typed name and email as before.
// The name and email on the proposal are always copied from the contact, so every old path keeps working. A new contact is
// made under skipAutomations: no workflow, no email, no text. An email already used by a contact of the project links
// that contact instead of making a second one. The job's own customer cannot also be the co-signer.
const sameText = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
async function cosignerFrom(db, scope, p, input) {
  const keep = { name: p.cosigner_name ?? null, email: p.cosigner_email ?? null, contact_id: p.cosigner_contact_id == null ? null : Number(p.cosigner_contact_id) };
  const pickedId = input.cosigner_contact_id != null && input.cosigner_contact_id !== '' ? idOf(input.cosigner_contact_id, 'Contact') : null;
  const newName = input.cosigner_new_name != null ? str(input.cosigner_new_name, { max: 120, label: 'Co-signer name' }) : '';
  let c = null;
  if (pickedId) {
    c = await db.get('SELECT id, name, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [pickedId, scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    if (input.cosigner_name !== undefined && !sameText(input.cosigner_name, c.name)) c = null; // the name was edited or cleared after picking: the typed name wins and the link ends
  } else if (newName) {
    if (newName.length < 2) fail(400, 'Co-signer name must be at least 2 characters');
    const email = emailOf(input.cosigner_new_email);
    const phone = str(input.cosigner_new_phone, { max: 40, label: 'Phone' });
    c = email ? await db.get('SELECT id, name, email FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [scope.projectId, scope.workspaceId, email]) : null;
    if (!c) c = await withFlags({ skipAutomations: true }, () => createContact(db, scope, { name: newName, email, phone, source: 'manual' }));
  }
  if (c) {
    const job = await db.get('SELECT contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [p.job_id, scope.workspaceId, scope.projectId]);
    if (job && job.contact_id != null && Number(job.contact_id) === Number(c.id)) fail(400, "The job's customer signs first. Pick another contact as the co-signer.");
    const name = String(c.name || '').trim();
    if (name.length < 2) fail(400, 'That contact needs a name of at least 2 characters to co-sign');
    return { name: name.slice(0, 120), email: c.email ? String(c.email).slice(0, 190) : null, contact_id: Number(c.id) };
  }
  // Typed by hand (the old way). A changed name or email, or a blank name, ends the link to a contact.
  if (input.cosigner_name === undefined && input.cosigner_email === undefined) return keep;
  const name = input.cosigner_name !== undefined ? (str(input.cosigner_name, { max: 120, label: 'Co-signer name' }) || null) : keep.name;
  const email = input.cosigner_email !== undefined ? (str(input.cosigner_email, { max: 190, label: 'Co-signer email' }) || null) : keep.email;
  const linked = keep.contact_id != null && name && sameText(name, keep.name) && sameText(email, keep.email);
  return { name, email, contact_id: linked ? keep.contact_id : null };
}
// Product choices describe what will be installed and have no effect on price.
function productSpecsFrom(input) {
  const labels = [].concat(input.spec_label ?? []);
  const rows = [].concat(input.spec_choices ?? []);
  if (labels.length !== rows.length || labels.length > 13) fail(400, 'Enter a label and choices for every product specification');
  const specs = [];
  const seen = new Set();
  for (const [i, raw] of labels.entries()) {
    if (typeof raw !== 'string' || typeof rows[i] !== 'string') fail(400, 'Enter the label and choices as text');
    const label = raw.trim();
    const choices = rows[i].split(/\r?\n/).map(v => v.trim()).filter(Boolean);
    if (!label && !choices.length) continue;
    if (!label || label.length > 80 || specs.length === 12) fail(400, 'Use up to 12 labeled specifications, with up to 80 characters per label');
    if (seen.has(label.toLowerCase())) fail(400, 'Give each specification a different label');
    if (choices.length < 2 || choices.length > 50 || choices.some(v => v.length > 120) ||
      new Set(choices.map(v => v.toLowerCase())).size !== choices.length) fail(400, `Enter 2 to 50 different choices of up to 120 characters for ${label}`);
    specs.push({ label, choices }); seen.add(label.toLowerCase());
  }
  return specs;
}
function selectedProductSpecs(specs, choices) {
  const values = choices == null ? [] : [].concat(choices);
  if (values.length !== specs.length || specs.some((s, i) => !s.choices.includes(values[i]))) {
    fail(400, 'Choose one offered value for every product specification');
  }
  return values;
}

export async function updateProposal(scope, input, checkPrice = null) {
  const id = idOf(input.id, 'Proposal');
  const pre = await one('SELECT template_id, job_id FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!pre) fail(404, 'Proposal not found');
  await requireJobAccess(scope, pre.job_id, 'Proposal not found'); // r11
  // RX-w8-26: turning Offer financing ON requires a saved GoodLeap login; the toggle is disabled in the editor
  // until then, and this is the server-side stop for a crafted post.
  if (input.setting__offer_financing !== undefined && !['', '0', 'false', 'off', 'no'].includes(String(input.setting__offer_financing).trim().toLowerCase()) && !(await goodleapSaved(scope)))
    fail(400, 'Connect GoodLeap first (Settings > Project connections > GoodLeap financing), then offer financing.');
  // Roofr lane 1: switching the measure. readMeasure checks the scope and the job access; the measure must be on this job.
  let swap = null;
  if (input.measure_id !== undefined) {
    const blank = input.measure_id === null || String(input.measure_id).trim() === '';
    const picked = blank ? null : await readMeasure(scope, input.measure_id);
    if (picked && Number(picked.job_id) !== Number(pre.job_id)) fail(400, 'That measure belongs to another job');
    if (picked?.source === 'plan') fail(400, 'A plan takeoff has no roof totals; pick a roof measure.');
    swap = { measure: picked };
  }
  // Recompute from the template while it exists (costs may have been filled in since), else from the frozen lines.
  const t = await templateFor(scope, pre.template_id);
  return tx(async db => {
    const p = await lockProposal(db, scope, id);
    checkRevision(p, input);
    if (p.status !== 'draft') fail(409, 'This proposal was sent. Sent proposals are frozen; create a new one to change it.');
    if (input.spec_label !== undefined || input.spec_choices !== undefined) {
      const specs = productSpecsFrom(input);
      await db.run('UPDATE field_proposals SET product_specs=? WHERE id=? AND workspace_id=? AND project_id=?',
        [specs.length ? JSON.stringify(specs) : null, p.id, scope.workspaceId, scope.projectId]);
    }
    const was = p.measure_id == null ? null : Number(p.measure_id);
    // RF-06: typed measurements on the proposal replace the attached measure's totals (measure detached, totals frozen as typed).
    const typed = manualTotalsOf(input);
    if (typed && swap && swap.measure) fail(400, 'Pick a measure or type the measurements, not both');
    const measureId = typed ? null : swap ? (swap.measure ? Number(swap.measure.id) : null) : was;
    const measureChanged = (!!swap || !!typed) && measureId !== was;
    const why = needsReplaceConfirm({ measureChanged, manualTyped: !!typed, confirmed: input.confirm_replace });
    if (why) fail(409, why);
    // Lane B: the editor's option edits (flat oe__ fields, or a whole option_edits JSON from add/remove option and upgrade).
    const edits = input.option_edits !== undefined ? editsOf(input.option_edits) : editsFromInput(input, editsOf(p.option_edits));
    const editsChanged = JSON.stringify(edits) !== JSON.stringify(editsOf(p.option_edits));
    const multiSelect = boolOf(input.multi_select, Number(p.multi_select) || 0);
    let wastePct = p.waste_pct == null ? null : Number(p.waste_pct);
    const wasteIn = boolOf(input.waste_recommended, 0) ? 'recommended' : (Array.isArray(input.waste_pct) ? input.waste_pct[input.waste_pct.length - 1] : input.waste_pct); // the page's "Use recommended" button
    if (wasteIn !== undefined) {
      if (RECOMMENDED.test(String(wasteIn).trim())) {
        const m = measureId == null ? null : (swap?.measure ?? await db.get('SELECT waste_pct_recommended FROM field_measures WHERE id=? AND workspace_id=? AND project_id=?', [measureId, scope.workspaceId, scope.projectId]));
        wastePct = wasteOfMeasure(m);
      } else wastePct = wasteOf(wasteIn);
    }
    const wasteChanged = wastePct !== (p.waste_pct == null ? null : Number(p.waste_pct));
    // RF-03: the "Round quantities" switch (hidden 0 + checkbox 1 on the page; 0/1 from the API). Changing it reprices.
    const roundWas = p.round_qty == null ? 1 : Number(p.round_qty);
    const roundQty = boolOf(input.round_qty, roundWas);
    const roundChanged = roundQty !== roundWas;
    // Roofr lane 4: which measure-report pages go into the proposal PDF. NULL = the report's standard pages (and the ventilation
    // page when the measure asks for it); a list = exactly those pages. All six standard pages ticked is stored as NULL.
    let reportPages = parse(p.report_pages, null);
    if (input.report_pages !== undefined) {
      const raw = (Array.isArray(input.report_pages) ? input.report_pages : [input.report_pages]).flatMap(v => String(v ?? '').split(',')).map(x => x.trim()).filter(Boolean);
      reportPages = raw.length ? reportPagesOf(raw) : 'none';
    }
    const cos = await cosignerFrom(db, scope, p, input); // RX-w8-01: pick a contact, or create one, or keep typing a name
    const next = {
      intro: input.intro === undefined ? p.intro : str(input.intro, { max: 20000, label: 'Intro' }),
      terms: input.terms === undefined ? p.terms : str(input.terms, { max: 20000, label: 'Terms' }),
      warranty: input.warranty === undefined ? p.warranty : str(input.warranty, { max: 20000, label: 'Warranty' }),
      discount_cents: input.discount !== undefined ? (centsOf(input.discount, 'Discount') ?? 0) : input.discount_cents !== undefined ? (Number(input.discount_cents) || 0) : Number(p.discount_cents),
      discount_pct: input.discount_pct !== undefined ? pctOf(input.discount_pct) : p.discount_pct == null ? null : Number(p.discount_pct),
      tax_rate_bp: taxBpOf(input, Number(p.tax_rate_bp) || 0),
      attach_report: boolOf(input.attach_report, Number(p.attach_report)),
      photo_ids: input.photo_ids !== undefined ? idList(input.photo_ids, 'Photo') : parse(p.photo_ids, null),
      cover_photo_id: input.cover_photo_id !== undefined ? (input.cover_photo_id === '' || input.cover_photo_id == null ? null : idOf(input.cover_photo_id, 'Cover photo')) : p.cover_photo_id,
      expires_at: input.expires_at !== undefined ? (input.expires_at === '' || input.expires_at == null ? null : fromBusinessTime(dateOf(input.expires_at, 'Expires'), '23:59')) : p.expires_at,
      // r12 BQ-28: co-signer (blank name = none), per-square prices, photo markup in the PDF.
      cosigner_name: cos.name, cosigner_email: cos.email, cosigner_contact_id: cos.contact_id,
      per_sq: perSqOf(input, parse(p.per_sq, null)),
      photo_markup: boolOf(input.photo_markup, p.photo_markup == null ? 1 : Number(p.photo_markup)),
    };
    // L3 (RX-w8-08): a photo picked for the album or the cover must be a live photo of this proposal's job (this workspace and project).
    // Photos already on the proposal are not asked again, so a photo removed from the job later never blocks saving the rest.
    {
      const had = new Set([...(parse(p.photo_ids, null) || []), p.cover_photo_id].filter(Boolean).map(Number));
      const want = [...new Set([...(next.photo_ids || []), next.cover_photo_id].filter(Boolean).map(Number))].filter(i => !had.has(i));
      if (want.length) {
        const ok = new Set((await db.all(`SELECT id FROM field_photos WHERE workspace_id=? AND project_id=? AND job_id=? AND deleted_at IS NULL AND id IN (${want.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, p.job_id, ...want])).map(r => Number(r.id)));
        const bad = want.find(i => !ok.has(i));
        if (bad) fail(400, `Photo ${bad} is not a photo of this job`);
      }
    }
    if (next.cosigner_name && next.cosigner_name.trim().length < 2) fail(400, 'Co-signer name must be at least 2 characters');
    if (!next.cosigner_name) next.cosigner_email = null;
    if (measureChanged && measureId != null && was == null && input.attach_report === undefined) next.attach_report = 1; // a first measure goes on the PDF unless told otherwise
    if (measureId == null) next.attach_report = 0; // nothing to attach
    if (reportPages === 'none') { if (next.attach_report) fail(400, 'Choose at least one report page, or untick "Attach the measurement report".'); reportPages = null; }
    else if (Array.isArray(reportPages) && REPORT_PAGES.filter(k => k !== 'ventilation').every(k => reportPages.includes(k)) && !reportPages.includes('ventilation')) reportPages = null;
    // Typing a dollar discount clears a percent one and the other way round; a percent, when present, wins.
    if ((input.discount !== undefined || input.discount_cents !== undefined) && input.discount_pct === undefined) next.discount_pct = null;
    if (next.discount_pct != null) next.discount_cents = 0;
    // The measure totals are frozen on the proposal; a switch re-freezes them from the new measure, nothing else does.
    const totals = typed ? typed : measureChanged ? (swap.measure ? parse(swap.measure.totals, {}) : null) : parse(p.measure_totals, null);
    const repriceable = !!(t && t.template.items.length);
    if (!repriceable && (measureChanged || wasteChanged || roundChanged)) fail(409, "This proposal's template was removed, so the measure, waste and rounding cannot be repriced. Create a new proposal from a template.");
    if (!repriceable && editsChanged) fail(409, "This proposal's template was removed, so its options cannot be repriced. Create a new proposal from a template.");
    // Roof parts ticked on this proposal are not in the template: read their catalog rows (this workspace and project only).
    const extraIds = repriceable ? partIdsOf(edits).filter(i => !t.itemsById.has(i)) : [];
    const itemsById = extraIds.length ? new Map([...t.itemsById, ...(await catalogById(scope, extraIds))]) : t?.itemsById;
    const frozen = repriceable ? buildOptions(t.template, totals, itemsById, wastePct, edits, roundQty) : parse(p.options, []);
    // r12 BQ-28: per-square options replace their option; squares from the attached measure, else the job's Squares.
    const jobSq = next.per_sq ? await db.get('SELECT squares FROM field_jobs WHERE id=?', [p.job_id]) : null;
    const base = withPerSq(frozen, next.per_sq, totals?.squares ?? jobSq?.squares ?? null);
    const options = base.map(o => optionTotals(o, { discount_cents: next.discount_cents, discount_pct: next.discount_pct, tax_rate_bp: next.tax_rate_bp }));
    await checkProposalOptions(db, scope, p.job_id, options);
    // The override action validates the actual repriced option and writes its
    // audit inside the same transaction as the draft revision.
    if (checkPrice) await checkPrice(db, p, options);
    await db.run(`UPDATE field_proposals SET intro=?, terms=?, warranty=?, discount_cents=?, discount_pct=?, tax_rate_bp=?, attach_report=?, photo_ids=?, cover_photo_id=?, expires_at=?, options=?, cosigner_name=?, cosigner_email=?, cosigner_contact_id=?, per_sq=?, photo_markup=?, measure_id=?, measure_totals=?, waste_pct=?, round_qty=?, report_pages=?, option_edits=?, multi_select=?, show_qty=?, show_unit_price=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`,
      [next.intro, next.terms, next.warranty, next.discount_cents, next.discount_pct, next.tax_rate_bp, next.attach_report, next.photo_ids ? JSON.stringify(next.photo_ids) : null, next.cover_photo_id, next.expires_at, JSON.stringify(options), next.cosigner_name, next.cosigner_email, next.cosigner_contact_id, next.per_sq ? JSON.stringify(next.per_sq) : null, next.photo_markup, measureId, totals ? JSON.stringify(totals) : null, wastePct, roundQty, reportPages ? JSON.stringify(reportPages) : null, Object.keys(edits.options).length || edits.settings ? JSON.stringify(edits) : null, multiSelect, boolOf(input.show_qty, Number(p.show_qty)), boolOf(input.show_unit_price, Number(p.show_unit_price)), p.id, scope.workspaceId, scope.projectId]);
    if (measureChanged) await writeLog(db, scope, p.job_id, KIND, typed ? `Proposal #${p.id}: typed measurements (${typed.squares != null ? `${typed.squares} sq` : 'no roof area'}) replaced ${was == null ? 'the quantities' : `measure #${was}`}; every mapped quantity repriced` : `Proposal #${p.id} now uses ${measureId == null ? 'no measure' : `measure #${measureId}`} (was ${was == null ? 'none' : `#${was}`}); repriced`);
    if (editsChanged) await writeLog(db, scope, p.job_id, KIND, `Proposal #${p.id}: options edited (${options.map(o => `${o.label} ${o.ready ? money(o.total_cents) : 'incomplete'}`).join(', ')})`);
    return { id: Number(p.id), revision: Number(p.revision) + 1, measure_id: measureId, waste_pct: wastePct, round_qty: roundQty, multi_select: !!multiSelect, options: options.map(summary) };
  });
}

// ---------- read ----------
export const SELECT = `SELECT p.*, d.number, d.public_token, d.snapshot, d.contact_id, j.job_code, j.status AS job_status, j.price_cents AS job_price_cents, j.address,
  c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone, c.company AS customer_company, ms.source AS measure_source, ms.image_scale IS NOT NULL AS measure_scaled, ms.waste_pct_recommended AS measure_waste_pct
  FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id JOIN field_jobs j ON j.id=p.job_id LEFT JOIN crm_contacts c ON c.id=j.contact_id LEFT JOIN field_measures ms ON ms.id=p.measure_id`;
// r6 photoai: a PDF built on a measure drawn on KyFromAbove imagery credits it in every page footer (Roofr spec,
// plan 2 "Attribution"). A typed-totals measure (source 'manual') used no imagery; no measure, no credit.
// r13 Roofr #22: a measure traced on an uploaded image (image_scale set) used no KyFromAbove imagery either.
export const usesImagery = (measureId, source, scaled = false) => measureId != null && source !== 'manual' && !Number(scaled);
export const isExpired = (row) => !!row.expires_at && ['sent', 'viewed', 'partially_signed', 'expired'].includes(row.status) && new Date(row.expires_at).getTime() < Date.now();
export function viewOf(row, extra = {}) {
  const snap = parse(row.snapshot, null);
  const expired = isExpired(row);
  const cosigner = row.cosigner_name ? { name: row.cosigner_name, email: row.cosigner_email || '', contact_id: row.cosigner_contact_id == null ? null : Number(row.cosigner_contact_id) } : null; // r12 BQ-28
  return {
    id: Number(row.id), document_id: Number(row.document_id), number: row.number ?? null, public_token: row.public_token ?? null, public_path: row.public_token ? `/p/${row.public_token}` : null, // set only on the public path (the visitor's own token)
    job: { id: Number(row.job_id), job_code: row.job_code, status: row.job_status, price_cents: row.job_price_cents == null ? null : Number(row.job_price_cents), address: row.address || '', customer_name: row.customer_name || '', customer_email: row.customer_email || '', customer_phone: row.customer_phone || '' },
    contact_id: row.contact_id == null ? null : Number(row.contact_id),
    business: snap?.business || null, location_brand: snap?.location_brand || null, customer: snap?.customer || { name: row.customer_name || '', email: row.customer_email || '', phone: row.customer_phone || '', company: row.customer_company || '' },
    status: expired && row.status !== 'expired' ? 'expired' : row.status, expired, can_sign: !expired && ['sent', 'viewed', 'partially_signed'].includes(row.status),
    rep_signature: parse(row.rep_signature, null), rep_signature_on: !!Number(row.rep_signature_on), rep_signature_user_id: row.rep_signature_user_id == null ? null : Number(row.rep_signature_user_id), // RX-w3-38: the choice made when the proposal was created
    cosigner, partially_signed_at: row.partially_signed_at ?? null, cosignature_id: row.cosignature_id ?? null, per_sq: parse(row.per_sq, null), photo_markup: row.photo_markup == null ? true : !!Number(row.photo_markup), // r12 BQ-28
    options: parse(row.options, []).map(o => { const g = groupBySection(o.lines); return g ? { ...o, section_groups: g } : o; }), chosen_option: row.chosen_option ?? null, template_name: row.template_name, template_id: row.template_id ?? null, measure_id: row.measure_id ?? null, measure_source: row.measure_source ?? null, imagery: usesImagery(row.measure_id ?? null, row.measure_source ?? null, row.measure_scaled), measure_totals: parse(row.measure_totals, null),
    // Lane B (migration 323): editor state, multi-select, what was signed, and when the proposal went out by email / text.
    product_specs: parse(row.product_specs, []) || [], chosen_product_specs: parse(row.chosen_product_specs, []) || [],
    customer_note: row.customer_note ?? null, option_edits: editsOf(row.option_edits), multi_select: !!Number(row.multi_select), chosen_options: parse(row.chosen_options, null) || (row.chosen_option ? [row.chosen_option] : []), chosen_upgrades: parse(row.chosen_upgrades, null) || {},
    emailed_at: row.emailed_at ?? null, texted_at: row.texted_at ?? null, measure_typed: row.measure_id == null && !!parse(row.measure_totals, null)?.typed,
    waste_pct: row.waste_pct == null ? null : Number(row.waste_pct), measure_waste_pct: row.measure_waste_pct == null ? null : Number(row.measure_waste_pct), // Roofr lane 1: the proposal's waste, and the attached measure's recommended waste
    round_qty: row.round_qty == null ? true : !!Number(row.round_qty), // RF-03: "Round quantities" (on = whole units)
    show_qty: !!Number(row.show_qty), show_unit_price: !!Number(row.show_unit_price), ...settingsOf(editsOf(row.option_edits)), offer_notes: offerNotes({ ...settingsOf(editsOf(row.option_edits)), options: parse(row.options, []) }), intro: row.intro || '', terms: row.terms || '', warranty: row.warranty || '',
    discount_cents: Number(row.discount_cents), discount_pct: row.discount_pct == null ? null : Number(row.discount_pct), tax_rate_bp: Number(row.tax_rate_bp) || 0,
    attach_report: !!Number(row.attach_report), report_pages: parse(row.report_pages, null), photo_ids: parse(row.photo_ids, null) || [], cover_photo_id: row.cover_photo_id ?? null,
    sent_at: row.sent_at, viewed_at: row.viewed_at, signed_at: row.signed_at, declined_at: row.declined_at, expires_at: row.expires_at, decline_reason: row.decline_reason ?? null, signature_id: row.signature_id ?? null,
    pdf_path: row.pdf_path, pdf_sha256: row.pdf_sha256, signed_pdf_path: row.signed_pdf_path, signed_pdf_sha256: row.signed_pdf_sha256, pdf_error: row.pdf_error ?? null, drive_file_id: row.drive_file_id ?? null, drive_note: DRIVE_NOTE,
    revision: Number(row.revision), created_at: row.created_at, updated_at: row.updated_at,
    // Proposal Trash (915): when it was trashed (null = live) and the status it carried in, for the restore.
    deleted_at: row.deleted_at ?? null, status_before_trash: row.status_before_trash ?? null,
    // Roofr lane H (migration 329): won / lost by hand, where it was copied from, cover style, the ordered sections.
    outcome: row.outcome ?? null, outcome_at: row.outcome_at ?? null, outcome_note: row.outcome_note ?? null, copied_from: row.copied_from == null ? null : Number(row.copied_from),
    cover_layout: row.cover_layout ?? null, cover_title: row.cover_title ?? null, sections: resolveSections(row.sections),
    signed_in_person: !!Number(row.signed_in_person), photo_captions: captionsOf(editsOf(row.option_edits)), document_photos: documentPhotosOf(editsOf(row.option_edits)), // Roofr lane L3 (Migration 342)
    views: { count: Number(row.view_count || 0), first_at: row.first_viewed_at ?? null, last_at: row.last_viewed_at ?? null }, // r13 Roofr #33
    ...extra,
  };
}
export async function listChangeOrders(scope, proposalId) {
  const owner = await one('SELECT job_id FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [idOf(proposalId, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (owner) await requireJobAccess(scope, owner.job_id, 'Proposal not found'); // r11
  const rows = await q('SELECT id, proposal_id, number, description, `lines`, delta_cents, status, pdf_path, pdf_sha256, signature_id, drive_file_id, created_at, sent_at, signed_at FROM field_change_orders WHERE proposal_id=? AND workspace_id=? AND project_id=? ORDER BY number, id',
    [idOf(proposalId, 'Proposal'), scope.workspaceId, scope.projectId]);
  return rows.map(r => ({ ...r, id: Number(r.id), number: Number(r.number), delta_cents: Number(r.delta_cents), lines: parse(r.lines, []), public_path: null, drive_note: DRIVE_NOTE }));
}
// r11 BUG-019 (2026-10-05): the contract value after change orders = the signed option's total + every SIGNED change
// order's delta (drafts and ones still waiting for a signature do not count). The job's own price is unchanged by
// design; this is the number the job, Job Profit (track A) and the proposal pages show beside it. null until signed.
export function contractValue(view) {
  const chosen = view && view.status === 'signed' ? signedTotal(view) : null;
  if (chosen == null) return null;
  const signed = (view.change_orders || []).filter(c => c.status === 'signed');
  const delta = signed.reduce((a, c) => a + Number(c.delta_cents || 0), 0);
  return { original_cents: chosen, change_orders_cents: delta, signed_change_orders: signed.length, after_change_orders_cents: chosen + delta };
}
// Lane B: the signed amount = every chosen option (multi-select) plus the upgrades the customer ticked. null when unknown.
export function signedTotal(view) {
  const keys = (view.chosen_options && view.chosen_options.length ? view.chosen_options : view.chosen_option ? [view.chosen_option] : []);
  if (!keys.length) return null;
  try { return chosenSummary(view.options || [], keys, view.chosen_upgrades || {}).total_cents; } catch { return null; }
}
// Same rule for a job: the picked bid (else the Repair Price) + the signed change orders on the job's proposals.
export async function contractValueForJob(scope, jobId) {
  const r = await one(`SELECT j.price_cents, (SELECT MAX(CASE WHEN picked=1 THEN amount_cents END) FROM field_bids b WHERE b.job_id=j.id) AS picked_cents,
      (SELECT COALESCE(SUM(co.delta_cents),0) FROM field_change_orders co JOIN field_proposals p ON p.id=co.proposal_id WHERE p.job_id=j.id AND co.status='signed') AS co_cents,
      (SELECT COUNT(*) FROM field_change_orders co JOIN field_proposals p ON p.id=co.proposal_id WHERE p.job_id=j.id AND co.status='signed') AS co_count
    FROM field_jobs j WHERE j.id=? AND j.workspace_id=? AND j.project_id=?`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Job not found');
  await requireJobAccess(scope, jobId);
  const base = r.picked_cents != null ? Number(r.picked_cents) : r.price_cents != null ? Number(r.price_cents) : null;
  if (base == null) return null;
  return { original_cents: base, change_orders_cents: Number(r.co_cents), signed_change_orders: Number(r.co_count), after_change_orders_cents: base + Number(r.co_cents) };
}
// r12 BQ-28: one attachment's bytes for /p/<token>/attachments/<n>.pdf (n = 1-based position), null when missing.
export async function publicAttachment(tkn, n) {
  if (!TOKEN.test(String(tkn || ''))) return null;
  const row = await one(`SELECT p.id, p.workspace_id, p.project_id FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id WHERE d.id=${DOC_TOKEN_SQL} AND p.status<>'draft'`, [hashToken(tkn)]);
  if (!row) return null;
  const list = await listAttachments({ workspaceId: row.workspace_id, projectId: row.project_id }, row.id);
  const a = list[Number(n) - 1];
  if (!a || a.hidden) return null; // L5 RX-w3-27: a hidden PDF section is not offered to the customer
  let bytes = await readStored(a.storage_path);
  if (bytes && a.excluded.length) { // L3: the customer's copy leaves out the pages the estimator hid
    try {
      const { PDFDocument } = await import('@cantoo/pdf-lib');
      const src = await PDFDocument.load(bytes, { updateMetadata: false }); const out = await PDFDocument.create();
      for (const pg of await out.copyPages(src, keptPages(src.getPageCount(), a.excluded))) out.addPage(pg);
      bytes = Buffer.from(await out.save({ useObjectStreams: false }));
    } catch { /* an unreadable file is served as stored */ }
  }
  return bytes ? { filename: a.filename, bytes } : null;
}
export async function readProposal(scope, id) {
  const row = await one(`${SELECT} WHERE p.id=? AND p.workspace_id=? AND p.project_id=?`, [idOf(id, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Proposal not found');
  await requireJobAccess(scope, row.job_id, 'Proposal not found'); // BUG-002
  const signatures = await listSignatures(scope, { kind: KIND, document_id: row.document_id });
  const change_orders = await listChangeOrders(scope, row.id);
  const view = viewOf(row, { signatures, change_orders });
  // RX-w8-26: resolve the financing offer here (the view builder is sync). The setting alone is not enough: the
  // GoodLeap line is offered only while a GoodLeap login is saved for the project, and the editor needs both facts.
  const glSaved = await goodleapSaved(scope);
  view.financing = { on: view.offer_financing === true, connected: glSaved, offered: view.offer_financing === true && glSaved };
  if (view.financing.offered) view.offer_notes = [...view.offer_notes, FINANCING_NOTE];
  return { ...view, rep_signature: await repSignatureOf(scope.workspaceId, view), contract: contractValue(view) }; // r11 BUG-019; RX-w3-38
}
export async function listProposals(scope, { job_id, status } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (job_id) { w += ' AND p.job_id=?'; args.push(idOf(job_id, 'Job')); }
  if (status) { if (!STATUSES.includes(status)) fail(400, `Status must be one of: ${STATUSES.join(', ')}`); w += ' AND p.status=?'; args.push(status); }
  const only = await jobFilterSql(scope, 'p.job_id'); // BUG-002
  const rows = await q(`${SELECT} WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL${w}${only.sql} ORDER BY p.id DESC LIMIT 300`, [...args, ...only.args]);
  return rows.map(r => { const v = viewOf(r); return { ...v, options: v.options.map(summary) }; });
}

// ---------- files ----------
const safeSeg = (s) => String(s || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'job';
export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
export const pdfRel = (workspaceId, jobCode, name) => `${workspaceId}/${safeSeg(jobCode)}/${name}`;
export async function writeStored(rel, bytes) {
  const abs = path.join(config.fileStorageDir, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, bytes);
  return abs;
}
export async function readStored(rel) {
  if (!rel) return null;
  try { return await fs.readFile(path.join(config.fileStorageDir, rel)); } catch { return null; }
}
// The measure report PDF to append, when the proposal attaches one: plan 2's measurePdfFile renders it on demand
// (deterministic bytes) or returns the cached file. A missing or failing report never blocks the proposal.
export async function reportBytes(scope, view) {
  if (!view.attach_report || !view.measure_id) return null;
  try {
    if (Array.isArray(view.report_pages) && view.report_pages.length) return Buffer.from(await renderReportPages(scope, view.measure_id, view.report_pages)); // Roofr lane 4: the picked pages only
    const f = await measurePdfFile(scope, view.measure_id); return await fs.readFile(f.abs);
  }
  catch { return null; }
}
// Photos belong to the camera lane (src/field/photos.js, migration 090, not on main when this was written). The names
// readThumb / listPhotos are that lane's planned API and are only called when the module exports them; otherwise the
// PDF simply has no photos and the pages say "Photos: not available yet".
async function usablePhoto(bytes, mime) {
  if (!bytes) return null;
  if (mime === 'image/heic' || mime === 'image/heif') {
    const { heicJpeg } = await import('./heic-photo.js');
    const jpeg = await heicJpeg(bytes);
    return jpeg && { buffer: jpeg, mime: 'image/jpeg' };
  }
  if (mime === 'image/png') {
    if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return null;
    const { guardPng } = await import('../util/png-guard.js');
    guardPng(bytes);
  } else if (mime !== 'image/jpeg' || bytes[0] !== 255 || bytes[1] !== 216) return null;
  const clean = stripMetadata(bytes);
  return clean && { buffer: clean, mime };
}

export async function photosFor(scope, view) {
  const ids = [view.cover_photo_id, ...(view.photo_ids || [])].filter(Boolean).map(Number).filter((v, i, a) => a.indexOf(v) === i).slice(0, 7);
  if (!ids.length && !(view.document_photos || []).length) return [];
  const photos = ids.length ? await import('./photos.js').catch(() => null) : null;
  const out = [];
  for (const id of photos?.readThumb ? ids : []) {
    // The proposal PDF is public (/p/<token>/proposal.pdf) and an embedded JPEG keeps its APP1 bytes: strip EXIF/GPS
    // first, and leave out a thumb that cannot be cleaned (PR #101 review, same rule as the public thumb routes).
    // r12 BQ-28: with photo markup on (default), a photo the editor annotated goes in with its annotations drawn on.
    // L3 (RX-w8-08): the row must be a photo of this proposal's job (when the view says which job); one that is not is left out.
    try {
      const jobSql = view.job?.id ? ' AND job_id=?' : '';
      const row = await one(`SELECT annotated_thumb IS NOT NULL AS a, caption, mime, bytes FROM field_photos WHERE deleted_at IS NULL AND id=? AND workspace_id=? AND project_id=?${jobSql}`, [id, scope.workspaceId, scope.projectId, ...(jobSql ? [view.job.id] : [])]);
      if (!row) continue;
      const marked = view.photo_markup !== false && !!Number(row.a);
      let photo;
      if (!marked && DOCUMENT_PHOTO_MIMES.includes(row.mime) && Number(row.bytes) <= MAX_DOCUMENT_PHOTO_BYTES) {
        const file = await photos.storagePathOf(scope, id);
        try {
          if (file && (await fs.stat(file)).size <= MAX_DOCUMENT_PHOTO_BYTES) {
            const bytes = await fs.readFile(file);
            // Older phone photos relying on EXIF orientation retain their already oriented preview.
            if (row.mime !== 'image/jpeg' || jpegOrientation(bytes) === 1) photo = await usablePhoto(bytes, row.mime);
          }
        } catch { /* mirrored or unreadable original: use the stored preview */ }
      }
      if (!photo) photo = await photos.readThumb(scope, id, { annotated: marked });
      if (photo) out.push({ ...photo, caption: (view.photo_captions || {})[id] || '', own_caption: row.caption || '', marked_up: marked });
    } catch { /* skip */ }
  }
  // L5 RX-w2-46: File Manager images added to this proposal follow the job photos (seven photos in all). Each one must still sit in this workspace and
  // project, live, on this job or at project level, and an owner-only file is left out for anyone below owner. A file that cannot be read is skipped.
  const docIds = (view.document_photos || []).map(Number);
  if (docIds.length && out.length < 7) {
    const { documentBytes } = await import('./documents.js');
    const owner = ['owner', 'admin'].includes(String(scope.role || ''));
    for (const did of docIds) {
      if (out.length >= 7) break;
      try {
        const doc = await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND (job_id IS NULL OR job_id=?)', [did, scope.workspaceId, scope.projectId, view.job.id]);
        if (!doc || !DOCUMENT_PHOTO_MIMES.includes(doc.mime) || Number(doc.size_bytes) > MAX_DOCUMENT_PHOTO_BYTES || (doc.access === 'owner' && !owner)) continue;
        const bytes = await documentBytes(doc);
        const photo = await usablePhoto(bytes, doc.mime);
        if (photo) out.push({ ...photo, caption: '', marked_up: false });
      } catch { /* skip */ }
    }
  }
  return out;
}

// ---------- r12 BQ-28: PDF attachments ----------
// A draft proposal takes up to MAX_ATTACHMENTS PDFs (spec sheets, warranty booklets, a site plan). Each is checked by its
// bytes (it must start with %PDF- and load with pdf-lib; the file name and the browser's type are not trusted), capped at
// MAX_ATTACHMENT_BYTES, stored under FILE_STORAGE_DIR beside the proposal PDFs, appended to the proposal PDF when it is
// made ready (so the hash the customer signs covers them) and listed on /p with a link each.
export const MAX_ATTACHMENTS = 5;
export const MAX_DOCUMENT_PHOTO_BYTES = 10 * 1024 * 1024; // L5 RX-w2-46: a File Manager image used as a photo (JPEG or PNG)
export const DOCUMENT_PHOTO_MIMES = ['image/jpeg', 'image/png', 'image/heic', 'image/heif'];
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // L5 RX-w3-27: 20 MB a file (was 10), as the other estimating apps; the guards below keep one proposal's memory where it was
export const MAX_ATTACHMENT_TOTAL_BYTES = 50 * 1024 * 1024; // every attachment on one proposal together: the old ceiling (5 x 10 MB)
export const MAX_ATTACHMENT_PAGES = 300; // a file with more pages is refused; the PDF is built in memory
const PDF_MAGIC = Buffer.from('%PDF-');
function attachmentInput(input) {
  const f = input.attachment ?? input.file;
  let buf = null; let filename = input.filename || null;
  if (f && typeof f === 'object' && Buffer.isBuffer(f.buffer)) { buf = f.buffer; filename = filename || f.filename; }
  else if (Buffer.isBuffer(f)) buf = f;
  else if (typeof (input.data ?? f) === 'string') {
    const raw = String(input.data ?? f).replace(/^data:[^,]*,/, '');
    if (raw.length > MAX_ATTACHMENT_BYTES * 1.4 + 100) fail(413, `An attachment must be ${MAX_ATTACHMENT_BYTES / 1048576} MB or less`);
    buf = Buffer.from(raw, 'base64');
  }
  if (!buf || !buf.length) fail(400, 'Choose a PDF file to attach');
  if (buf.length > MAX_ATTACHMENT_BYTES) fail(413, `An attachment must be ${MAX_ATTACHMENT_BYTES / 1048576} MB or less`);
  if (buf.length < 8 || !buf.subarray(0, 5).equals(PDF_MAGIC)) fail(400, 'Only PDF files can be attached (the file does not start with %PDF-)');
  const name = String(filename || 'attachment.pdf').replace(/[\u0000-\u001f\\/]/g, '_').trim().slice(0, 150) || 'attachment.pdf';
  return { buf, filename: /\.pdf$/i.test(name) ? name : `${name}.pdf` };
}
export async function listAttachments(scope, proposalId) {
  const rows = await q('SELECT id, proposal_id, filename, storage_path, bytes, pages, sha256, position, excluded_pages, created_at FROM field_proposal_attachments WHERE proposal_id=? AND workspace_id=? AND project_id=? ORDER BY position, id',
    [idOf(proposalId, 'Proposal'), scope.workspaceId, scope.projectId]);
  // L5 RX-w3-27: a file whose PDF section is hidden is left out of the PDF, the page's list and the customer's download (hidden: true).
  const pr = await one('SELECT sections FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [idOf(proposalId, 'Proposal'), scope.workspaceId, scope.projectId]);
  const slots = pdfSlots(resolveSections(pr?.sections));
  return rows.map((r, i) => ({ id: Number(r.id), n: i + 1, filename: r.filename, bytes: Number(r.bytes), pages: Number(r.pages), sha256: r.sha256, storage_path: r.storage_path, excluded: String(r.excluded_pages || '').split(',').map(Number).filter(n => n >= 1), created_at: r.created_at, hidden: !!(slots.get(Number(r.id)) && !slots.get(Number(r.id)).visible), has_section: slots.has(Number(r.id)) }));
}
export async function attachmentBytes(scope, proposalId) {
  const out = [];
  for (const a of await listAttachments(scope, proposalId)) { const b = await readStored(a.storage_path); if (b) out.push({ id: a.id, filename: a.filename, bytes: b, excluded: a.excluded }); }
  return out;
}
async function checkedAttachment(input) {
  const { buf, filename } = attachmentInput(input);
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  let pages = 0;
  try { pages = (await PDFDocument.load(buf, { updateMetadata: false })).getPageCount(); } catch { fail(400, 'That PDF could not be read (damaged or password-protected). Attach another file.'); }
  if (!pages) fail(400, 'That PDF has no pages');
  if (pages > MAX_ATTACHMENT_PAGES) fail(400, `An attachment can have ${MAX_ATTACHMENT_PAGES} pages at most (this one has ${pages})`);
  return { buf, filename, pages };
}
async function insertAttachment(db, scope, p, { buf, filename, pages }, incrementRevision) {
  const have = await db.get('SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM field_proposal_attachments WHERE proposal_id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
  const n = Number(have.n);
  if (n >= MAX_ATTACHMENTS) fail(400, `A proposal takes at most ${MAX_ATTACHMENTS} attachments`);
  if (Number(have.bytes) + buf.length > MAX_ATTACHMENT_TOTAL_BYTES) fail(413, `The attachments on one proposal can total ${MAX_ATTACHMENT_TOTAL_BYTES / 1048576} MB at most`);
  const job = await db.get('SELECT job_code FROM field_jobs WHERE id=?', [p.job_id]);
  const hash = sha256(buf);
  const rel = pdfRel(scope.workspaceId, job?.job_code, `Proposal-${p.id}-att-${hash.slice(0, 16)}.pdf`);
  await writeStored(rel, buf);
  const r = await db.run('INSERT INTO field_proposal_attachments (workspace_id, project_id, proposal_id, filename, storage_path, bytes, pages, sha256, position, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, p.id, filename, rel, buf.length, pages, hash, n, scope.userId ?? null]);
  const lay = await db.get('SELECT sections FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]); // L5 RX-w3-27: the file becomes a section, at the end of the list until it is moved
  await db.run('UPDATE field_proposals SET revision=revision+?, sections=? WHERE id=? AND workspace_id=? AND project_id=?', [incrementRevision ? 1 : 0, JSON.stringify(withPdfSection(resolveSections(lay?.sections), { attachment_id: Number(r.insertId), name: filename })), p.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, p.job_id, KIND, `Proposal #${p.id}: attached ${filename} (${pages} page${pages === 1 ? '' : 's'})`);
  return { id: Number(r.insertId), proposal_id: Number(p.id), filename, pages, bytes: buf.length, sha256: hash };
}
export async function addAttachment(scope, input) {
  const file = await checkedAttachment(input);
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id);
    if (p.status !== 'draft') fail(409, 'This proposal was sent. Attachments are frozen with it; create a new proposal to change them.');
    return insertAttachment(db, scope, p, file, true);
  });
}
// L3 (RX-w8-10, RX-w3-27): leave pages of an attached PDF out of the proposal. A draft only; hiding every page is refused.
export async function setAttachmentPages(scope, input) {
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id);
    checkRevision(p, input);
    if (p.status !== 'draft') fail(409, 'This proposal was sent. Attachments are frozen with it.');
    const a = await db.get('SELECT * FROM field_proposal_attachments WHERE id=? AND proposal_id=? AND workspace_id=? AND project_id=?', [idOf(input.attachment_id, 'Attachment'), p.id, scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Attachment not found');
    const gone = excludedPagesOf(input.excluded_pages, Number(a.pages));
    await db.run('UPDATE field_proposal_attachments SET excluded_pages=? WHERE id=? AND workspace_id=? AND project_id=?', [gone.length ? gone.join(',') : null, a.id, scope.workspaceId, scope.projectId]);
    await db.run('UPDATE field_proposals SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, p.job_id, KIND, `Proposal #${p.id}: ${a.filename} ${gone.length ? `without page${gone.length === 1 ? '' : 's'} ${gone.join(', ')}` : 'with every page'}`);
    return { id: Number(a.id), excluded: gone, revision: Number(p.revision) + 1 };
  });
}
// Removing a draft leaves the job, source files, and all delivered or filed records intact.
export async function deleteDraftProposal(scope, input) {
  const { confirmDelete } = await import('../crm/store.js');
  confirmDelete(input);
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id);
    if (p.status !== 'draft' || p.sent_at || p.signed_at || p.pdf_path || p.signature_id) {
      fail(409, 'Only an unshared draft proposal can be deleted.');
    }
    checkRevision(p, input);
    const ids = [p.id, scope.workspaceId, scope.projectId];
    const docIds = [p.document_id, scope.workspaceId, scope.projectId];
    const doc = await db.get('SELECT kind, status, number, public_token FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', docIds);
    if (!doc || doc.kind !== KIND || doc.status !== 'draft' || doc.number || doc.public_token) {
      fail(409, 'A numbered or shared proposal stays on file.');
    }
    const linked = await db.get(`SELECT 1 AS used FROM field_proposals p WHERE p.id=? AND p.workspace_id=? AND p.project_id=? AND (
      EXISTS (SELECT 1 FROM field_proposal_versions v WHERE v.proposal_id=p.id AND v.workspace_id=p.workspace_id AND v.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM field_material_orders m WHERE m.proposal_id=p.id AND m.workspace_id=p.workspace_id AND m.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM field_change_orders c WHERE c.proposal_id=p.id AND c.workspace_id=p.workspace_id AND c.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM pm_owner_approvals a WHERE a.proposal_id=p.id AND a.workspace_id=p.workspace_id AND a.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM concierge_requests r WHERE r.proposal_id=p.id AND r.workspace_id=p.workspace_id AND r.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM field_order_templates t WHERE t.source_proposal_id=p.id AND t.workspace_id=p.workspace_id AND t.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM field_work_orders w WHERE w.workspace_id=p.workspace_id AND w.project_id=p.project_id AND w.job_id=p.job_id AND JSON_CONTAINS(CASE WHEN JSON_VALID(w.source_proposal_ids) THEN w.source_proposal_ids ELSE '[]' END, CAST(p.id AS CHAR)))
      OR EXISTS (SELECT 1 FROM field_proposal_sends s WHERE s.proposal_id=p.id AND s.workspace_id=p.workspace_id AND s.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM crm_documents d WHERE d.source_document_id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id)
      OR EXISTS (SELECT 1 FROM crm_manual_payments m WHERE m.document_id=p.document_id AND m.workspace_id=p.workspace_id AND m.project_id=p.project_id))`, ids);
    if (linked) fail(409, 'This draft has a filed version or linked record and must stay on file.');
    const files = await db.all('SELECT DISTINCT storage_path FROM field_proposal_attachments WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('DELETE FROM field_proposal_attachments WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    for (const file of files) await cleanAttachmentPath(db, scope, file.storage_path);
    await db.run('DELETE FROM field_proposal_events WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('UPDATE field_proposals SET copied_from=NULL WHERE copied_from=? AND workspace_id=? AND project_id=?', ids);
    await db.run('UPDATE field_chat_messages SET proposal_id=NULL WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('UPDATE field_proposal_ai_runs SET proposal_id=NULL WHERE proposal_id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('DELETE FROM crm_document_lines WHERE document_id=? AND workspace_id=?', docIds.slice(0, 2));
    await db.run('DELETE FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', ids);
    await db.run('DELETE FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', docIds);
    await writeLog(db, scope, p.job_id, KIND, `Deleted draft proposal #${p.id}`);
    await activity(db, scope, 'field.proposal.deleted', p.id, 'Unshared draft');
    return { id: Number(p.id), job_id: Number(p.job_id), deleted: true };
  });
}

async function cleanAttachmentPath(db, scope, rel) {
  const shared = await db.get('SELECT COUNT(*) AS n FROM field_proposal_attachments WHERE workspace_id=? AND storage_path=?', [scope.workspaceId, rel]);
  if (!Number(shared.n)) db.after(() => fs.rm(path.join(config.fileStorageDir, rel), { force: true }).catch(() => {}));
}
export async function removeAttachment(scope, input) {
  return tx(async db => {
    const p = await lockProposal(db, scope, input.id);
    if (p.status !== 'draft') fail(409, 'This proposal was sent. Attachments are frozen with it.');
    const a = await db.get('SELECT * FROM field_proposal_attachments WHERE id=? AND proposal_id=? AND workspace_id=?', [idOf(input.attachment_id, 'Attachment'), p.id, scope.workspaceId]);
    if (!a) fail(404, 'Attachment not found');
    await db.run('DELETE FROM field_proposal_attachments WHERE id=?', [a.id]);
    const lay = await db.get('SELECT sections FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [p.id, scope.workspaceId, scope.projectId]); // L5 RX-w3-27: its section goes with it (a proposal with no stored list keeps the default)
    await db.run('UPDATE field_proposals SET revision=revision+1, sections=? WHERE id=? AND workspace_id=? AND project_id=?', [lay?.sections == null ? null : JSON.stringify(withoutPdfSection(resolveSections(lay.sections), a.id)), p.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, p.job_id, KIND, `Proposal #${p.id}: removed attachment ${a.filename}`);
    await cleanAttachmentPath(db, scope, a.storage_path);
    return { id: Number(a.id), removed: true };
  });
}

// ---------- r12 BQ-28: save a proposal as a template ----------
// Writes a new field_templates row from this proposal: its option labels, pricing and rates and catalog items come from
// the template it was made from (with the same quantity overrides); intro, terms and warranty are the proposal's own
// text (when they still equal the template's text with merge tags filled in, the template's raw text with the tags is
// kept instead, so a reused template does not carry this customer's name). A per-square option has no catalog item to
// save; the result lists it in per_sq_not_saved.
export async function saveAsTemplate(scope, input) {
  const v = await readProposal(scope, input.id);
  const tpl = await import('./templates.js');
  const src = v.template_id ? await tpl.readProposalTemplate(scope, v.template_id).catch(e => { if (e.statusCode === 404) return null; throw e; }) : null;
  const name = str(input.name || `${v.template_name || 'Proposal'} (from ${v.number || `draft #${v.id}`})`, { max: 120, min: 1, label: 'Template name' });
  const job = await one('SELECT j.*, c.name AS customer_name, c.company AS customer_company FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.id=?', [v.job.id]);
  const ctx = tagCtx(job || {}, v.measure_totals);
  const textOf = k => (src && renderTags(src[k] || '', ctx) === (v[k] || '') ? (src[k] || '') : (v[k] || ''));
  const created = await tpl.upsertProposalTemplate(scope, { name, roof_kind: src?.roof_kind || 'shingle', intro: textOf('intro'), terms: textOf('terms'), warranty: textOf('warranty'),
    show_qty: v.show_qty ? '1' : '0', show_unit_price: v.show_unit_price ? '1' : '0', ...(src?.min_margin_bp != null ? { min_margin_bp: String(src.min_margin_bp) } : {}) });
  let revision = created.revision;
  // RX-w3-33: the proposal's own option edits — its upgrades, its added options and its estimate settings — become the new
  // template's option defaults. Saved before the per-option pass below: setTemplateOption routes an added option to its
  // editor, which needs the copied entry to exist first. The two settings the proposal keeps in columns ride along.
  const carried = tpl.defaultsFromEdits({ ...(v.option_edits || {}), settings: { ...(v.option_edits?.settings || {}), multi_select: !!v.multi_select, round_qty: !!v.round_qty } });
  if (Object.keys(carried.options).length || carried.settings) {
    revision = await tx(async db => {
      const row = await tpl.lockProposalTemplate(db, scope, created.id);
      return (await tpl.saveOptionDefaults(db, scope, row, carried, 'carried from the proposal')).revision;
    });
  }
  const perSq = Object.keys(v.per_sq || {});
  for (const o of v.options) {
    const so = src?.options?.[o.key];
    const rate = so?.rate_bp ?? (o.pricing !== 'per_sq' ? o.rate_bp : null);
    revision = (await tpl.setTemplateOption(scope, { template_id: created.id, revision, option: o.key, label: o.label, pricing: so?.pricing || (o.pricing === 'markup' ? 'markup' : 'margin'), ...(rate != null ? { rate_bp: String(rate) } : {}), description: o.description || '' })).revision;
  }
  const items = src ? src.items.map(i => ({ option: i.option, catalog_id: i.catalog_id, qty_override: i.qty_override, sort: i.sort, section: i.section || '' }))
    : v.options.flatMap(o => o.lines.filter(l => l.catalog_id).map((l, i) => ({ option: o.key, catalog_id: l.catalog_id, qty_override: null, sort: i + 1, section: l.section || '' })));
  const kept = items.filter(i => !perSq.includes(i.option) || src);
  if (kept.length) revision = (await tpl.setTemplateItems(scope, { template_id: created.id, revision, items: kept })).revision;
  await writeLogNoTx(scope, v.job.id, `Proposal ${v.number || `#${v.id}`} saved as template "${name}"`);
  return { template_id: Number(created.id), name, items: kept.length, revision, per_sq_not_saved: perSq };
}
const writeLogNoTx = (scope, jobId, said) => tx(db => writeLog(db, scope, jobId, KIND, said));
export async function viewIn(db, scope, id) {
  const row = await db.get(`${SELECT} WHERE p.id=? AND p.workspace_id=? AND p.project_id=?`, [id, scope.workspaceId, scope.projectId]);
  return row ? viewOf(row) : null;
}
// Same counter shape as crm/payments.js (its nextNumber is not exported); kind 'proposal', prefix 'P-'.
async function nextNumber(db, scope, kind, prefix) {
  await db.run('INSERT IGNORE INTO crm_doc_counters (project_id, kind, next_number) VALUES (?,?,1)', [scope.projectId, kind]);
  const row = await db.get('SELECT next_number FROM crm_doc_counters WHERE project_id=? AND kind=? FOR UPDATE', [scope.projectId, kind]);
  await db.run('UPDATE crm_doc_counters SET next_number=next_number+1 WHERE project_id=? AND kind=?', [scope.projectId, kind]);
  return `${prefix}${String(row.next_number).padStart(4, '0')}`;
}
// The PDF header reads the same company block as an estimate: payment settings (and the snapshot, once sent), plus the
// project's domain as the website. Empty settings stay empty; nothing here is a hardcoded phone or address.
export function proposalBrand(scope, view) {
  return documentBrand({
    workspace_id: scope.workspaceId, project_id: scope.projectId, contact_id: view.contact_id ?? null,
    field_job_id: view.job?.id ?? null, snapshot: view.business || view.location_brand ? { business: view.business, location_brand: view.location_brand } : null,
  });
}
export async function withPdfBusiness(scope, view, extra = {}) {
  const brand = await proposalBrand(scope, view);
  const business = { ...(view.business || {}), name: brand.name, address: brand.address || '', phone: brand.phone || '', email: brand.email || '', website: brand.website || '', contact_name: brand.contact_name || '', salesperson_name: brand.salesperson_name || '' };
  return { ...view, ...extra, business, rep_signature: await repSignatureOf(scope.workspaceId, view), branding: extra.branding || brand.branding }; // RX-w3-38
}
async function snapshotOf(db, scope, contactId, jobId) {
  const cfg = await db.get('SELECT business_name, business_address, business_phone, business_email FROM crm_payment_settings WHERE project_id=?', [scope.projectId]);
  const c = await db.get('SELECT name, email, phone, company FROM crm_contacts WHERE id=?', [contactId]);
  const brand = await freezeLocationBrand(db, scope, jobId, contactId);
  return JSON.stringify({ business: { name: cfg?.business_name || '', address: cfg?.business_address || '', phone: cfg?.business_phone || '', email: cfg?.business_email || '' }, customer: c || null, ...brand });
}

// ---------- send ----------
// draft → sent: every option must be priced (no NULL cost, no unmeasured item, a rate set) and at or above the template's
// minimum margin; the number comes from the P- counter; the business + customer are snapshotted; the unsigned PDF is
// rendered, hashed and stored. Nothing is emailed or texted here: deliverProposal (RF-12) sends, and the page offers "Copy link".
export async function sendProposal(scope, input) {
  const pdfMod = await import('./pdf.js');
  // nextNumber bumps the shared crm_doc_counters row: MariaDB 1020 restarts the transaction (crm/store.js txRetry). The PDF
  // is written to the same path on every attempt, so a restarted attempt leaves the final one's file.
  return txRetry(async db => {
    const p = await lockProposal(db, scope, input.id);
    checkRevision(p, input);
    if (p.status !== 'draft') fail(409, 'This proposal was already sent');
    const options = parse(p.options, []);
    await checkProposalOptions(db, scope, p.job_id, options);
    const blockers = [];
    for (const o of options) {
      if (!o.ready) blockers.push(`${o.label}: ${(o.incomplete || []).join(', ') || 'not priced'}`);
      else if (o.below_min_margin) blockers.push(o.min_rate_bp != null ? `${o.label} is below its minimum ${o.pricing === 'markup' ? 'markup' : 'margin'} (${(o.min_rate_bp / 100).toFixed(2)}%)` : `${o.label} is below the minimum margin (${(o.margin_bp / 100).toFixed(2)}% < ${(o.min_margin_bp / 100).toFixed(2)}%)`);
    }
    if (blockers.length) fail(400, `Cannot send until every option is priced and at or above its minimum margin. ${blockers.join('; ')}`);
    if (p.expires_at && new Date(p.expires_at).getTime() < Date.now()) fail(400, 'The expiry date is in the past');
    const doc = await db.get('SELECT * FROM crm_documents WHERE id=? FOR UPDATE', [p.document_id]);
    const number = await nextNumber(db, scope, KIND, 'P-');
    const sets = settingsOf(editsOf(p.option_edits)); // L2 (RX-w8-25): expiry on by default, 30 days unless the estimator typed another count; off = no expiry
    const expires = sets.expires === false ? null : (p.expires_at || fromBusinessTime(businessDay(new Date(Date.now() + sets.expires_days * 86400000)).date, '23:59'));
    await db.run("UPDATE crm_documents SET number=?, status='sent', snapshot=?, issue_date=CURDATE(), revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [number, await snapshotOf(db, scope, doc.contact_id, p.job_id), doc.id]);
    const rep = await companySignatureAtSend(db, scope, p.job_id);
    await db.run("UPDATE field_proposals SET status='sent', sent_at=NOW(3), expires_at=?, revision=revision+1, rep_signature_on=IF(?,0,rep_signature_on) WHERE id=? AND workspace_id=? AND project_id=?", [expires, rep.configured, p.id, scope.workspaceId, scope.projectId]);
    if (rep.signature) await db.run('UPDATE field_proposals SET rep_signature=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(rep.signature), p.id, scope.workspaceId, scope.projectId]);
    const view = await viewIn(db, scope, p.id);
    const bytes = await pdfMod.proposalPdf(await withPdfBusiness(scope, view), { signed: false, at: view.sent_at, report: await reportBytes(scope, view), photos: await photosFor(scope, view), attachments: await attachmentBytes(scope, view.id) });
    const hash = sha256(bytes);
    const rel = pdfRel(scope.workspaceId, view.job.job_code, `Proposal-${p.id}.pdf`);
    await writeStored(rel, bytes);
    await db.run('UPDATE field_proposals SET pdf_path=?, pdf_sha256=? WHERE id=?', [rel, hash, p.id]);
    await writeLog(db, scope, p.job_id, KIND, `Proposal ${number} ready to share (send it by email or text, or copy the link, from the proposal page): ${options.map(o => `${o.label} ${money(o.total_cents)}`).join(', ')}`);
    await activity(db, scope, 'field.proposal.sent', p.id, number);
    await emitEvent(db, scope, 'proposal.sent', doc.contact_id, { proposal_id: Number(p.id), number, document_id: Number(doc.id), job_id: Number(p.job_id) });
    await emitEvent(db, scope, 'documents_contracts', doc.contact_id, { status: 'sent', proposal_id: Number(p.id), number, job_id: Number(p.job_id) }); // GHL-487
    // The first customer link is made here and returned once; the database keeps only its hash (src/crm/public-links.js).
    const linkToken = await mintLink(scope, 'document', doc.id, { source: 'send', run: (sql, args) => db.run(sql, args) });
    return { id: Number(p.id), number, status: 'sent', public_path: `/p/${linkToken}`, pdf_sha256: hash, pdf_path: rel };
  });
}

// ---------- RF-12: send the proposal by email or by text from the proposal page ----------
// Email rides the same gated path invoices use (crm/doc-email.js: workspace switch, queued crm_messages row, crm_doc_email
// job). A text is drafted in the contact's thread by crm/phone/messages.js and goes through its send gate. Texting was
// turned on by the owner (Nov 29 2026): a text is refused up front only when texting is NOT CONFIGURED for the project
// (no Twilio connection saved and CRM_TWILIO_ENABLED unset); once configured, the phone gate decides each send and a
// draft through a closed gate stays blocked with its reason - never shown as sent.
export const SMS_FLAG = 'CRM_TWILIO_ENABLED';
export const SMS_OFF_DETAIL = TEXTING_NOT_CONFIGURED;
export const smsOn = () => !!config.crm?.twilioEnabled;
// Configured = the flag is on OR this project has a Twilio connection saved (crm/phone/provider.js).
export async function smsConfigured(scope) { return textingConfigured(scope.workspaceId, scope.projectId); }
// Roofr L5 RX-w8-32: the email dialog's fields. A request with none of them filled (the one-click button, the API, MCP) takes the original path
// below unchanged: same gates, same single message, same result.
const DIALOG_FIELDS = ['cc', 'bcc', 'attach', 'job_file_ids', 'upload', 'uploads', 'subject', 'body', 'template', 'template_id', 'include_cosigner', 'preview'];
const usesDialog = (input) => DIALOG_FIELDS.some((k) => { const v = input[k]; return Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' ? true : String(v ?? '').trim() !== ''; });
// RX-w8-33: the text dialog's fields (a typed message or a picked text template, and Preview). A request with none of
// them filled (the one-click Send by text button, the API, MCP) takes the original one-line text path unchanged.
const TEXT_DIALOG_FIELDS = ['body', 'template', 'preview'];
const usesTextDialog = (input) => TEXT_DIALOG_FIELDS.some((k) => String(input[k] ?? '').trim() !== '');
export async function deliverProposal(scope, input) {
  const channel = String(input.channel || '').trim().toLowerCase();
  if (!SEND_CHANNELS.includes(channel)) fail(400, 'Send by email or by text');
  const id = idOf(input.id, 'Proposal');
  let view = await readProposal(scope, id);
  if (!['draft', 'sent', 'viewed', 'partially_signed'].includes(view.status)) fail(409, `This proposal is ${view.status.replace('_', ' ')}; it is not sent again`);
  // Every gate is checked before a draft is made ready, so a refused send never leaves a proposal frozen and unsent.
  const ch = sendChannels(view)[channel];
  if (!ch.ok) fail(400, ch.why);
  if (view.contact_id == null) fail(400, 'This job has no customer contact to send to. Set the customer on the Job page.');
  if (channel === 'email' && !(await outboundEmailOn(null, scope.workspaceId))) fail(409, OFF_DETAIL);
  if (channel === 'sms' && !(await smsConfigured(scope))) fail(409, SMS_OFF_DETAIL);
  const consent = await one('SELECT suppressed, status FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=?', [view.contact_id, channel, scope.workspaceId]);
  if (consent && (Number(consent.suppressed) === 1 || consent.status === 'revoked')) fail(409, `The customer opted out of ${channel === 'email' ? 'email' : 'texts'}`);
  // Roofr L5 RX-w8-32 (the email dialog): To the customer and, when ticked, the co-signer; Cc and Bcc; a template; a typed subject and
  // message with dynamic fields; files from the job or uploaded. All of it is checked here, before a draft is made ready, so a refused
  // send never freezes a proposal. Nothing typed = the editable system email, exactly as before.
  const dialogOn = channel === 'email' && usesDialog(input);
  const textDialogOn = channel === 'sms' && usesTextDialog(input); // RX-w8-33
  const dlg = (dialogOn || textDialogOn) ? await import('./send-dialog.js') : null; // dynamic: send-dialog pulls in the CRM send path, which never imports this module
  const dialog = { cc: [], bcc: [], files: [], cosigner: null, preview: false };
  const bizFallback = (await one('SELECT business_name FROM crm_payment_settings WHERE project_id=?', [scope.projectId]))?.business_name || '';
  const bizNow = () => view.business?.name || bizFallback; // read when the email is composed: a draft gets its business name once it is made ready
  const fieldsFor = (name, number, who, link) => ({ customer_name: String(name || '').split(/\s+/)[0] || 'there', business: bizNow(), number: number || '', proposal_number: number || '', cosigner_name: view.cosigner?.name || '', link, job_address: view.job.address || '' });
  const composeFor = (name, number, link) => dlg.composeDialogMail(scope, input, { kind: 'proposal', values: fieldsFor(name, number, null, link), link, systemVars: { customer_name: String(name || '').split(/\s+/)[0] || 'there', business: bizNow(), number: number || '' }, defaults: { subject: 'Proposal @number from @business', body: 'Hello @customer_name,\n\nYour proposal @number is ready. Review the options, choose the one you want and sign.', button: 'View Proposal' }, contactId: view.contact_id, jobId: view.job.id });
  if (dialogOn) {
    dialog.cc = dlg.cleanCopies(input.cc, 'CC'); dialog.bcc = dlg.cleanCopies(input.bcc, 'Bcc');
    dialog.preview = ['1', 'true', 'on', 'yes', true, 1].includes(input.preview);
    if (['1', 'true', 'on', 'yes', true, 1].includes(input.include_cosigner)) {
      if (!view.cosigner?.name) fail(400, 'This proposal has no co-signer');
      if (!EMAIL_RE.test(String(view.cosigner.email || '').trim())) fail(400, 'The co-signer has no email address. Add it on the proposal, then send.');
      dialog.cosigner = view.cosigner;
    }
    const placeholder = `${config.appUrl}/p/your-private-link`;
    const trial = await composeFor(view.job.customer_name, view.number || 'P-0000', placeholder); // a bad subject or message stops here
    dialog.files = await dlg.gatherAttachments(scope, input, { jobId: view.job.id });
    if (dialog.preview) return { preview: true, ...dlg.previewOf({ to: ch.to, cc: dialog.cc, bcc: dialog.bcc, mail: trial, files: dialog.files, outboundOn: true }), cosigner_to: dialog.cosigner ? dialog.cosigner.email : null };
  }
  // RX-w8-33 (the text dialog): a typed message with @fields, or a picked text template (channel 'sms', no add-on
  // gate), composed here before a draft is made ready so a bad text stops the send the same way a bad email does.
  // Preview returns the exact text and sends nothing. Nothing typed and no template = the original one-line text.
  let composeText = null;
  if (textDialogOn) {
    dialog.preview = ['1', 'true', 'on', 'yes', true, 1].includes(input.preview);
    const pickedText = String(input.template ?? '').trim() ? await dlg.resolveTextChoice(scope, input.template, { contactId: view.contact_id, jobId: view.job.id }) : null;
    const rawText = pickedText ? pickedText.body : String(input.body ?? '').trim();
    if (!rawText) fail(400, 'Write the text or pick a text template');
    // A draft has no number yet; the preview promises the exact text, so @number reads the number the
    // proposal will get from the counter (peeked, never consumed). A made-ready send re-reads view and
    // the real assigned number wins at compose time.
    let draftNumber = view.number || null;
    if (!draftNumber) {
      const c = await one('SELECT next_number FROM crm_doc_counters WHERE project_id=? AND kind=?', [scope.projectId, KIND]);
      draftNumber = `P-${String(c ? c.next_number : 1).padStart(4, '0')}`;
    }
    composeText = (link) => dlg.composeTextBody({ body: rawText, values: fieldsFor(view.job.customer_name, view.number || draftNumber, null, link) });
    if (dialog.preview) return { preview: true, channel: 'sms', to: ch.to, text: composeText(`${config.appUrl}/p/your-private-link`) };
  }
  let madeReady = false;
  // A draft is made ready first (number, frozen options, PDF, first link), then sent: one click from the editor.
  if (view.status === 'draft') { await sendProposal(scope, { id, revision: input.revision }); view = await readProposal(scope, id); madeReady = true; }
  const biz = view.business?.name || (await one('SELECT business_name FROM crm_payment_settings WHERE project_id=?', [scope.projectId]))?.business_name || '';
  const contact = { id: view.contact_id, name: view.job.customer_name, email: ch.to, phone: ch.to };
  return tx(async db => {
    const p = await lockProposal(db, scope, id);
    const doc = { id: Number(p.document_id), number: view.number };
    const link = await docLink({ id: doc.id, workspace_id: scope.workspaceId, project_id: scope.projectId }, { run: (sql, args) => db.run(sql, args), path: '/p/', source: channel });
    let messageId; let copiesSkipped = []; let cosignerSent = null;
    if (channel === 'email' && !dialogOn) {
      const mail = await composeFromTemplate(scope.workspaceId, 'doc_proposal', { customer_name: String(contact.name || '').split(/\s+/)[0] || 'there', business: biz, number: doc.number || `#${doc.id}` }, link);
      let conv = await db.get('SELECT id FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=? AND workspace_id=?', [scope.projectId, contact.id, 'email', scope.workspaceId]);
      if (!conv) { const ins = await db.run("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [scope.workspaceId, scope.projectId, contact.id]); conv = { id: ins.insertId }; }
      const m = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, body_html, status, blocked_reason) VALUES (?,?,?,'email','outbound',?,?,?,?,'queued','')",
        [scope.workspaceId, scope.projectId, conv.id, ch.to, mail.subject.slice(0, 200), mail.text, mail.html || null]);
      messageId = Number(m.insertId);
      await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [messageId, mail.subject.slice(0, 200), conv.id, scope.workspaceId]);
      db.after(() => enqueue(DOC_EMAIL_JOB, { key: `mail:${messageId}`, messageId }, { workspaceId: scope.workspaceId, dedupe: true }));
    } else if (channel === 'email') {
      // The one gated door (consent, the Outbound email switch, Cc / Bcc screening, the queued crm_doc_email job): the same insert the
      // proposal email always made, now with Cc, Bcc, files and the co-signer's own message.
      const { queueMoneyMessage } = await import('../crm/pay-messages.js');
      const mail = await composeFor(contact.name, doc.number || `#${doc.id}`, link);
      const first = await queueMoneyMessage(db, scope, { id: contact.id, name: contact.name, email: ch.to }, { channel: 'email', subject: mail.subject, body: mail.text, html: mail.html, cc: dialog.cc, bcc: dialog.bcc, files: dialog.files });
      if (first.status !== 'queued') fail(409, first.reason || OFF_DETAIL);
      messageId = first.message_id; copiesSkipped = first.copies_skipped;
      if (dialog.cosigner) {
        const who = await dlg.contactForAddress(db, scope, { name: dialog.cosigner.name, email: dialog.cosigner.email, contactId: dialog.cosigner.contact_id });
        const link2 = await docLink({ id: doc.id, workspace_id: scope.workspaceId, project_id: scope.projectId }, { run: (sql, args) => db.run(sql, args), path: '/p/', source: 'email' });
        const mail2 = await composeFor(who.name, doc.number || `#${doc.id}`, link2);
        const second = await queueMoneyMessage(db, scope, { id: who.id, name: who.name, email: who.email }, { channel: 'email', subject: mail2.subject, body: mail2.text, html: mail2.html, files: dialog.files });
        if (second.status === 'queued') {
          cosignerSent = { to: who.email, message_id: second.message_id };
          await db.run('INSERT INTO field_proposal_sends (workspace_id, project_id, proposal_id, channel, message_id, destination, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, p.id, 'email', second.message_id, String(who.email).slice(0, 254), scope.userId ?? null]);
        } else cosignerSent = { to: who.email, skipped: second.reason };
      }
    } else {
      const { draftText } = await import('../crm/phone/messages.js'); // dynamic: messages.js imports the CRM store, never this module
      messageId = Number(await draftText(db, scope, { id: contact.id, phone: ch.to }, 'sms', composeText ? composeText(link) : composeDocText({ kind: 'send_proposal', doc, contact, business: biz, link })));
    }
    await db.run('INSERT INTO field_proposal_sends (workspace_id, project_id, proposal_id, channel, message_id, destination, created_by) VALUES (?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, p.id, channel, messageId, ch.to.slice(0, 254), scope.userId ?? null]);
    const col = channel === 'email' ? 'emailed_at' : 'texted_at';
    await db.run(`UPDATE field_proposals SET ${col}=COALESCE(${col}, NOW(3)) WHERE id=? AND workspace_id=?`, [p.id, scope.workspaceId]);
    await writeLog(db, scope, p.job_id, KIND, `Proposal ${view.number} ${channel === 'email' ? 'emailed' : 'texted'} to ${ch.to}`);
    await activity(db, scope, channel === 'email' ? 'field.proposal.emailed' : 'field.proposal.texted', p.id, `${view.number} ${ch.to}`);
    return { id: Number(p.id), number: view.number, status: view.status, channel, to: ch.to, message_id: messageId, made_ready: madeReady, ...(dialogOn ? { cc: dialog.cc, bcc: dialog.bcc, copies_skipped: copiesSkipped, attachments: dialog.files.length, cosigner: cosignerSent } : {}) };
  });
}
// Every email and text sent for a proposal, with the delivery state crm_messages reports (queued / sending / sent / failed / blocked).
export async function listSends(scope, proposalId) {
  const rows = await q(`SELECT s.id, s.channel, s.destination, s.created_at, s.created_by, m.status, m.blocked_reason
    FROM field_proposal_sends s LEFT JOIN crm_messages m ON m.id=s.message_id WHERE s.workspace_id=? AND s.project_id=? AND s.proposal_id=? ORDER BY s.id`, [scope.workspaceId, scope.projectId, idOf(proposalId, 'Proposal')]);
  return rows.map(r => ({ id: Number(r.id), channel: r.channel, destination: r.destination, created_at: r.created_at, created_by: r.created_by == null ? null : Number(r.created_by), status: r.status || 'queued', blocked_reason: r.blocked_reason || '' }));
}

// ---------- RF-05: add / remove options and upgrades (each is one updateProposal with the whole option_edits) ----------
async function editOptions(scope, input, fn) {
  const id = idOf(input.id, 'Proposal');
  const pre = await one('SELECT template_id, option_edits, status, job_id FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!pre) fail(404, 'Proposal not found');
  await requireJobAccess(scope, pre.job_id, 'Proposal not found');
  if (pre.status !== 'draft') fail(409, 'This proposal was sent. Sent proposals are frozen; create a new one to change it.');
  const t = await templateFor(scope, pre.template_id);
  if (!t) fail(409, "This proposal's template was removed, so its options cannot be changed. Create a new proposal from a template.");
  const cur = editsOf(pre.option_edits);
  const next = fn(cur, t.template);
  if (cur.settings && !next.settings) next.settings = cur.settings; // the show toggles survive add / remove option and upgrade
  return updateProposal(scope, { id, revision: input.revision, option_edits: JSON.stringify(next) });
}
const optionKeyOf = (input) => String(input.option ?? input.key ?? '').trim();
// The workspace default (Settings > Company): a blank rate on a new option takes the default %, and the default minimum rides along.
export const withProfitDefaults = (input, profile) => ({
  ...input,
  ...((input.rate_pct === undefined || String(input.rate_pct).trim() === '') && input.rate_bp === undefined && profile?.proposal_default_rate_bp != null ? { rate_pct: String(profile.proposal_default_rate_bp / 100), ...(input.profit_type ? {} : { profit_type: profile.proposal_profit_type }) } : {}),
  ...((input.min_rate_pct === undefined || String(input.min_rate_pct).trim() === '') && input.min_rate_bp == null && profile?.proposal_min_rate_bp != null ? { min_rate_pct: String(profile.proposal_min_rate_bp / 100) } : {}),
});
export const addOption = async (scope, input) => { const inp = withProfitDefaults(input, await getProfile(scope.workspaceId)); return editOptions(scope, input, (edits, template) => addOptionEdit(edits, template, inp)); };
export const duplicateOption = (scope, input) => editOptions(scope, input, (edits, template) => duplicateOptionEdit(edits, template, input));
export const removeOption = (scope, input) => editOptions(scope, input, (edits) => removeOptionEdit(edits, optionKeyOf(input)));
export const addUpgrade = (scope, input) => editOptions(scope, input, (edits, template) => {
  const key = optionKeyOf(input);
  if (!optionSpecs(template, edits).some(s => s.key === key)) fail(400, 'Pick one of this proposal\'s options for the upgrade');
  return addUpgradeEdit(edits, key, input);
});
export const removeUpgrade = (scope, input) => editOptions(scope, input, (edits) => removeUpgradeEdit(edits, optionKeyOf(input), String(input.upgrade_id ?? input.upgrade ?? '')));
// Roof parts (Marcos 2026-10-31): tick or untick catalog items on one option of a draft proposal. pick = the ids left ticked
// (repeated form field, array, or comma list). The reprice is updateProposal's: an unpriced part keeps the option incomplete.
export function pickIds(v) {
  const list = (Array.isArray(v) ? v : [v]).flatMap(x => String(x ?? '').split(',')).map(x => x.trim()).filter(Boolean);
  return [...new Set(list.map(x => idOf(x, 'Catalog item')))];
}
export async function setPartPicks(scope, input) {
  const ticked = new Set(pickIds(input.pick ?? input.picks));
  const active = new Set((await q('SELECT id FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1', [scope.workspaceId, scope.projectId])).map(r => Number(r.id)));
  const foreign = [...ticked].filter(i => !active.has(i));
  if (foreign.length) fail(404, `Catalog item not found: ${foreign.join(', ')}`);
  const key = optionKeyOf(input);
  return editOptions(scope, input, (edits, template) => applyPicks(edits, template, key, ticked, active));
}
export const setPartQty = (scope, input) => editOptions(scope, input, (edits, template) => setPartQtyEdit(edits, template, optionKeyOf(input), input.catalog_id, input.qty));
// What the Roof parts panel needs for one option: the options with their item counts, and the catalog ids on the chosen one.
export async function partsState(scope, proposalId, optionKey = '') {
  const pre = await one('SELECT template_id, option_edits FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [idOf(proposalId, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (!pre) fail(404, 'Proposal not found');
  const t = await templateFor(scope, pre.template_id);
  if (!t) return null;
  const specs = optionSpecs(t.template, editsOf(pre.option_edits));
  const key = specs.some(s => s.key === optionKey) ? optionKey : (specs[0]?.key || '');
  const spec = specs.find(s => s.key === key);
  return { options: specs.map(s => ({ key: s.key, label: s.label, count: s.items.length })), key, ids: (spec ? spec.items : []).map(i => Number(i.catalog_id)) };
}

// ---------- public (no session; the token is the credential) ----------
const scopeOfRow = (row) => ({ workspaceId: row.workspace_id, projectId: row.project_id, userId: null });
// The id a live (not turned off) link points to, or null. Called BEFORE the transaction opens (plain read on the pool: no
// lock, and no snapshot started inside the signing transaction).
async function liveRef(tokenSql, tkn) {
  const r = await one(`SELECT ${tokenSql} AS ref_id`, [hashToken(tkn)]);
  return r?.ref_id ? Number(r.ref_id) : null;
}
// `live` is liveRef(DOC_TOKEN_SQL, tkn). The document is locked by id: a subquery inside the FOR UPDATE would also take
// shared locks on public_link_tokens (MariaDB), and two taps on Sign deadlocked on them.
// Revocation is re-checked under that lock: the link row is read FOR UPDATE after the document is locked, so a revoke (an
// UPDATE of that row) either finished first (404 here) or waits until this transaction ends. A statement of its own, after the
// lock, keeps the ER_CHECKREAD-safe order: nothing is read in the transaction before the first locking read.
async function linkStillLive(db, kind, workspaceId, refId, tkn) {
  const r = await db.get('SELECT id FROM public_link_tokens WHERE workspace_id=? AND kind=? AND ref_id=? AND token_hash=? AND revoked_at IS NULL FOR UPDATE', [workspaceId, kind, refId, hashToken(tkn)]);
  return !!r;
}
async function lockByToken(db, tkn, live) {
  if (!live) return null;
  const row = await db.get(`${SELECT} WHERE d.id=? AND p.status<>'draft' FOR UPDATE`, [live]);
  if (!row || !(await linkStillLive(db, 'document', row.workspace_id, live, tkn))) return null;
  return { ...row, public_token: tkn };
}
// Captions of the attached photos from the photos lane; null when that module is not there yet (the page says so).
export async function photoCaptions(scope, view) {
  const ids = (view.photo_ids || []).map(Number);
  if (!ids.length) return [];
  const photos = await import('./photos.js').catch(() => null);
  if (!photos?.listPhotos) return null;
  try {
    const res = await photos.listPhotos(scope, { job_id: view.job.id, limit: 200 });
    return (res?.items || []).filter(i => ids.includes(Number(i.id))).map(i => ({ id: Number(i.id), caption: (view.photo_captions || {})[i.id] || i.caption || '', stage: i.stage || '' })); // L3: the caption typed for this proposal wins
  } catch { return null; }
}
// L3 (RX-w8-08, RX-w3-26): the album of a proposal whose Photos section has a layout (images per page); null for the classic layout, which
// the page shows as a caption list. The page album shows every picked photo (the PDF prints the first as the cover and the rest in the
// layout). Each item: n (its place in the album), the caption typed for this proposal or else the photo's own, and whether it is the
// marked-up version. src is where the page loads it from (a customer link, or the staff preview).
export async function albumOf(scope, view, base) {
  const per = planOf(view.sections).photoPerPage;
  if (!per || !(view.photo_ids || []).length && !view.cover_photo_id) return null;
  const photos = await photosFor(scope, view).catch(() => []);
  return { per_page: per, items: photos.map((ph, k) => ({ n: k + 1, caption: ph.caption || ph.own_caption || '', marked_up: !!ph.marked_up, src: `${base}${k + 1}`, })) };
}
// One album image for the page: n is 1-based. The cover is part of the page album. Only an image of this proposal's own list is ever served.
export async function albumImage(scope, view, n) {
  const i = Number(n);
  if (!Number.isInteger(i) || i < 1 || i > 40) return null;
  if (!planOf(view.sections).photoPerPage) return null; // the classic layout has no images on the page
  const ph = (await photosFor(scope, view).catch(() => []))[i - 1];
  return ph ? { buffer: ph.buffer, mime: ph.mime === 'image/png' ? 'image/png' : 'image/jpeg' } : null;
}
// The customer's copy of an album image: the proposal comes from its link, never from the request.
export async function publicAlbumImage(tkn, n) {
  if (!TOKEN.test(String(tkn || ''))) return null;
  const found = await one(`${SELECT} WHERE d.id=${DOC_TOKEN_SQL} AND p.status<>'draft'`, [hashToken(tkn)]);
  return found ? albumImage(scopeOfRow(found), viewOf(found), n) : null;
}
// L3 (RX-w8-30, RX-w3-41): the customer's page as staff see it before anything is sent. Read only, no link, nothing counted or
// frozen. A draft shows "Draft" for its number. The gate names what is missing (a customer, a priced option).
export async function previewProposal(scope, id) {
  const v = await readProposal(scope, id);
  const why = previewGate(v);
  if (why.length) fail(409, `Incomplete proposal: ${why.join(' ')}`);
  const report = v.attach_report && v.measure_id ? await one('SELECT id FROM field_measures WHERE id=? AND workspace_id=?', [v.measure_id, scope.workspaceId]) : null;
  const attachments = (await listAttachments(scope, v.id)).filter(a => !a.hidden).map(a => ({ n: a.n, filename: a.filename, pages: a.pages - a.excluded.length, bytes: a.bytes }));
  return { ...v, number: v.number || 'Draft', can_sign: false, preview: true, public_token: null, sections: withRichHtml(withPills(v.sections, signersFrom(v.cosigner?.name, v.signatures, f => `${businessTime(f)} ET`))), attachments, photos: await photoCaptions(scope, v), album: await albumOf(scope, v, `/field/proposal/${v.id}/photo/`).then(a => a && { ...a, items: a.items.map(it => ({ ...it, src: `${it.src}?project=${scope.projectId}` })) }), has_report: !!report, _scope: scope };
}
// "Sign now": the estimator hands the device to the customer. A draft is made ready first (number, frozen PDF, link: the same
// step as Send); a proposal that is already out gets a fresh link. Returns the page to open; the signature itself is taken by the
// ordinary sign step, which records that it was captured on a signed-in staff device.
export async function signNow(scope, input = {}) {
  const row = await one('SELECT id, status, deleted_at FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.id ?? input.proposal_id, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Proposal not found');
  if (row.deleted_at) fail(409, 'This proposal is in the trash. Restore it first.');
  if (['signed', 'declined', 'expired', 'voided'].includes(row.status)) fail(409, `This proposal is ${row.status}; it cannot be signed now.`);
  if (row.status === 'draft') {
    const v = await readProposal(scope, row.id); // job access is checked here
    const why = previewGate(v);
    if (why.length) fail(409, `Incomplete proposal: ${why.join(' ')}`);
    const sent = await sendProposal(scope, { id: row.id, revision: input.revision });
    return { id: Number(row.id), public_path: sent.public_path };
  }
  return proposalLink(scope, { id: row.id });
}
export async function publicProposal(tkn) {
  if (!TOKEN.test(String(tkn || ''))) return null;
  const found = await one(`${SELECT} WHERE d.id=${DOC_TOKEN_SQL} AND p.status<>'draft'`, [hashToken(tkn)]);
  if (!found) return null;
  const row = { ...found, public_token: tkn }; // the visitor's own token: the page builds its /p/<token>/sign etc. addresses from it
  const scope = scopeOfRow(row);
  const view = viewOf(row);
  const signatures = row.signature_id ? await listSignatures(scope, { kind: KIND, document_id: row.document_id }) : [];
  // A change order's own link is made when the customer opens it (/p/<token>/change-order/<n>), never stored here.
  const change_orders = (await listChangeOrders(scope, row.id)).filter(c => c.status !== 'draft').map(c => ({ ...c, public_path: `/p/${tkn}/change-order/${c.number}` }));
  // The report is rendered on demand by plan 2 (measurePdfFile), so it exists whenever the measure row does.
  const report = view.attach_report && view.measure_id ? await one('SELECT id FROM field_measures WHERE id=? AND workspace_id=?', [view.measure_id, row.workspace_id]) : null;
  // _scope is for this module and the route only; the customer JSON (pub in src/routes/proposals.js) never includes it.
  // r12 BQ-28: attachments are listed (name, pages, a link by position); storage paths never leave this module.
  const attachments = (await listAttachments(scope, row.id)).filter(a => !a.hidden).map(a => ({ n: a.n, filename: a.filename, pages: a.pages - a.excluded.length, bytes: a.bytes })); // L3: pages the estimator hid are not counted
  return { ...view, rep_signature: await repSignatureOf(scope.workspaceId, view), sections: withRichHtml(withPills(view.sections, signersFrom(view.cosigner?.name, signatures, v => `${businessTime(v)} ET`))), album: await albumOf(scope, view, `/p/${tkn}/photo/`), signatures, change_orders, attachments, contract: contractValue({ ...view, change_orders }), photos: await photoCaptions(scope, view), has_report: !!report, _scope: scope }; // r11 BUG-019: contract
}
// First open while 'sent' → 'viewed' (once, with its event). An open past expires_at persists 'expired' instead.
export async function markViewed(tkn) {
  const live = TOKEN.test(String(tkn || '')) ? await liveRef(DOC_TOKEN_SQL, tkn) : null;
  return tx(async db => {
    const row = await lockByToken(db, tkn, live);
    if (!row) return { changed: false };
    const scope = scopeOfRow(row);
    if (isExpired(row) && row.status !== 'expired') {
      await db.run("UPDATE field_proposals SET status='expired', revision=revision+1 WHERE id=?", [row.id]);
      await db.run("UPDATE crm_documents SET status='expired', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [row.document_id]);
      await writeLog(db, scope, row.job_id, KIND, `Proposal ${row.number} expired (link opened after ${businessTime(row.expires_at)} ET)`);
      return { changed: true, status: 'expired' };
    }
    if (row.status !== 'sent') return { changed: false, status: row.status };
    await db.run("UPDATE field_proposals SET status='viewed', viewed_at=NOW(3), revision=revision+1 WHERE id=?", [row.id]);
    await db.run("UPDATE crm_documents SET status='viewed', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [row.document_id]);
    await writeLog(db, scope, row.job_id, KIND, `Proposal ${row.number} viewed by the customer`);
    await emitEvent(db, scope, 'proposal.viewed', row.contact_id, { proposal_id: Number(row.id), number: row.number, job_id: Number(row.job_id) });
    await emitEvent(db, scope, 'documents_contracts', row.contact_id, { status: 'viewed', proposal_id: Number(row.id), number: row.number, job_id: Number(row.job_id) }); // GHL-487
    return { changed: true, status: 'viewed' };
  });
}
const agreed = (v) => v === true || /^(1|true|on|yes)$/i.test(String(v ?? ''));

// The sign transaction (contracts §7, in order). addBid / pickBid / moveJob in store.js each open their own transaction
// and lock the job row, so they cannot run inside this one; the same statements are issued here, with the same Job Log
// wording, and `job.status` is emitted when the job moves. Only a quote (Needs Bid / Bid Submitted) moves to Sold.
export async function signProposal(tkn, input) {
  const live = TOKEN.test(String(tkn || '')) ? await liveRef(DOC_TOKEN_SQL, tkn) : null;
  return tx(async db => {
    const row = await lockByToken(db, tkn, live);
    if (!row) fail(404, 'Proposal unavailable');
    const scope = scopeOfRow(row);
    if (row.status === 'signed') fail(409, 'Already signed');
    if (row.status === 'declined') fail(409, 'This proposal was declined');
    if (row.status === 'voided') fail(409, 'This proposal was voided'); // 915: the trash confirm killed it; the link stays readable but never signable
    if (row.status === 'expired' || isExpired(row)) fail(410, `This proposal expired on ${businessTime(row.expires_at)} ET`);
    if (!agreed(input.agree)) fail(400, 'Please tick "I agree to the terms" to sign');
    const options = parse(row.options, []);
    // r12 BQ-28: the second signature of a co-signed proposal signs the option the first signer chose.
    // Lane B (RF-05): several options when the proposal allows multi-select, plus the upgrades the customer ticked.
    const multi = !!Number(row.multi_select);
    const second = row.status === 'partially_signed';
    const storedKeys = parse(row.chosen_options, null) || (row.chosen_option ? [row.chosen_option] : []);
    let keys; let upgradesByKey;
    if (second) {
      const asked = input.options != null && input.options !== '' ? input.options : input.option;
      if (asked != null && asked !== '' && JSON.stringify(pickedOptions(options, input, true)) !== JSON.stringify(storedKeys)) fail(400, 'The first signer chose another option. The co-signer signs the same option.');
      keys = storedKeys; upgradesByKey = parse(row.chosen_upgrades, null) || {};
    } else {
      keys = pickedOptions(options, input, multi);
      upgradesByKey = upgradesPicked(options, keys, input.upgrades);
    }
    const specs = parse(row.product_specs, []) || [];
    const firstChoices = parse(row.chosen_product_specs, []) || [];
    const choices = second && input.product_choices == null ? firstChoices : selectedProductSpecs(specs, input.product_choices);
    if (second && JSON.stringify(choices) !== JSON.stringify(firstChoices)) fail(400, 'The co-signer signs the product specifications the customer chose');
    const chosen = chosenSummary(options, keys, upgradesByKey); // 400 when an option is unknown or not priced
    if (!row.pdf_sha256 || String(input.hash || '') !== String(row.pdf_sha256)) fail(400, 'This proposal changed since you opened it. Reload the page and sign again.');
    const png = parseSignaturePng(input.signature_png);
    const name = str(input.name, { max: 120, min: 2, label: 'Full name' });
    const email = input.email ? str(input.email, { max: 190, label: 'Email' }) : null;
    const note = input.note ? str(input.note, { max: 2000, label: 'Note' }) : null; // L2 (RX-w8-37): the customer's note for the contractor, saved with the signature
    let first = null;
    if (second) {
      first = (await listSignatures(scope, { kind: KIND, document_id: row.document_id })).find(r => Number(r.id) === Number(row.signature_id)) || null;
      if (first && String(first.signer_name || '').trim().toLowerCase() === name.trim().toLowerCase()) fail(400, `${first.signer_name} already signed. The co-signer signs with their own name.`);
    }
    // RX-w8-01: the co-signer signs after the customer. Before the customer's signature, the co-signer's name (or email) is
    // refused on the server; the page only shows the line as waiting.
    if (!second && row.cosigner_name && (sameText(name, row.cosigner_name) || (email && row.cosigner_email && sameText(email, row.cosigner_email)))) fail(409, `The co-signer signs after the customer. ${row.cosigner_name} can sign once the customer has.`);
    const sig = await signDocument(scope, { kind: KIND, document_id: row.document_id, signer: { name, email, ip: input.ip || null, user_agent: input.user_agent || null }, png, hash: row.pdf_sha256, strokes: input.signature_strokes }, db); // 117
    if (!second && choices.length) await db.run('UPDATE field_proposals SET chosen_product_specs=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(choices), row.id, scope.workspaceId, scope.projectId]);
    if (note) await db.run('UPDATE field_proposals SET customer_note=? WHERE id=? AND workspace_id=?', [note, row.id, row.workspace_id]);
    if (input.in_person) await db.run('UPDATE field_proposals SET signed_in_person=1 WHERE id=? AND workspace_id=?', [row.id, row.workspace_id]); // L3 (RX-w8-31): captured on a signed-in staff device
    if (!second && row.cosigner_name) {
      // First of two signatures: recorded with its own audit row (name, email, IP, browser, hash, time); nothing else
      // moves until the co-signer signs (no bid, no Sold, no signed PDF, no Drive copy).
      await db.run("UPDATE field_proposals SET status='partially_signed', chosen_option=?, chosen_options=?, chosen_upgrades=?, partially_signed_at=?, signature_id=?, revision=revision+1 WHERE id=? AND workspace_id=?", [keys[0], JSON.stringify(keys), JSON.stringify(upgradesByKey), sig.signed_at, sig.id, row.id, scope.workspaceId]);
      await writeLog(db, scope, row.job_id, KIND, `Proposal ${row.number}: ${chosen.label} ${money(chosen.total_cents)} signed by ${name}; waiting for the co-signer (${row.cosigner_name})`);
      await activity(db, scope, 'field.proposal.partially_signed', row.id, `${row.number} ${chosen.label}`);
      return { id: Number(row.id), status: 'partially_signed', chosen_option: keys[0], chosen_options: keys, total_cents: chosen.total_cents, signature_id: sig.id, waiting_for: row.cosigner_name };
    }
    if (second) await db.run("UPDATE field_proposals SET status='signed', signed_at=?, cosignature_id=?, revision=revision+1 WHERE id=?", [sig.signed_at, sig.id, row.id]);
    else await db.run("UPDATE field_proposals SET status='signed', chosen_option=?, chosen_options=?, chosen_upgrades=?, signed_at=?, signature_id=?, revision=revision+1 WHERE id=? AND workspace_id=?", [keys[0], JSON.stringify(keys), JSON.stringify(upgradesByKey), sig.signed_at, sig.id, row.id, scope.workspaceId]);
    // The crm_documents row becomes a real signed document: the chosen options' lines (and ticked upgrades) and totals.
    await db.run('DELETE FROM crm_document_lines WHERE document_id=?', [row.document_id]);
    let pos = 0;
    const taxRate = chosen.parts[0].tax_rate_bp;
    for (const part of chosen.parts) {
      for (const l of part.option.lines) {
        await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents) VALUES (?,?,?,?,NULL,?,?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, row.document_id, pos++, String(l.name).slice(0, 500), String(l.unit || 'each').slice(0, 20), Math.round(Number(l.qty) * 1000), l.unit_price_cents ?? 0, Number(taxRate) > 0 ? 1 : 0, l.line_total_cents]);
      }
      for (const u of part.upgrades.selected) {
        await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents) VALUES (?,?,?,?,NULL,?,?,?,?,?,?)',
          [scope.workspaceId, scope.projectId, row.document_id, pos++, `Upgrade: ${u.name}`.slice(0, 500), 'each', 1000, u.price_cents, Number(taxRate) > 0 ? 1 : 0, u.price_cents]);
      }
    }
    await db.run("UPDATE crm_documents SET status='signed', subtotal_cents=?, discount_cents=?, tax_rate_bp=?, tax_cents=?, total_cents=?, responded_at=NOW(), revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?",
      [chosen.subtotal_cents, chosen.discount_cents, Number(taxRate) || 0, chosen.tax_cents, chosen.total_cents, row.document_id]);
    // Job: bid option + pick (store.addBid / store.pickBid statements), then Sold only from a quote status.
    const job = await db.get('SELECT * FROM field_jobs WHERE id=? FOR UPDATE', [row.job_id]);
    if (!job) fail(404, 'Job not found');
    const bid = await db.run('INSERT INTO field_bids (workspace_id, project_id, job_id, label, description, amount_cents) VALUES (?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, String(chosen.label).slice(0, 80), `Proposal ${row.number}, signed by ${name}`.slice(0, 5000), chosen.total_cents]);
    await writeLog(db, scope, job.id, 'update_job', `Bid option "${chosen.label}": ${money(chosen.total_cents)}`);
    await db.run('UPDATE field_bids SET picked = (id = ?) WHERE job_id=? AND workspace_id=?', [bid.insertId, job.id, scope.workspaceId]);
    await db.run("UPDATE field_jobs SET price_cents=?, revision=revision+1, updated_by='app' WHERE id=?", [chosen.total_cents, job.id]);
    await writeLog(db, scope, job.id, 'update_job', `Customer picked "${chosen.label}": Repair Price ${job.price_cents == null ? '(blank)' : money(job.price_cents)} → ${money(chosen.total_cents)}`);
    const quote = QUOTE_STATUSES.includes(job.status);
    if (quote) {
      await db.run("UPDATE field_jobs SET status='Sold', revision=revision+1, updated_by='app' WHERE id=?", [job.id]);
      await writeLog(db, scope, job.id, 'status', `Status: ${job.status || '(blank)'} → Sold`);
      // Agreed payload with the JobNimbus lane: { job_id, contact_id, from, to }; contactId = the job's contact (may be null).
      await emitEvent(db, scope, 'job.status', job.contact_id ?? null, { job_id: Number(job.id), contact_id: job.contact_id == null ? null : Number(job.contact_id), from: job.status, to: 'Sold' });
      await (await import('../journey-sync.js')).afterJobChange(db, scope, job.id); // journey: the deal follows Sold
    }
    await writeLog(db, scope, job.id, KIND, `Signed: ${chosen.label} ${money(chosen.total_cents)} by ${second && first ? `${first.signer_name} and ${name}` : name}${quote ? '' : ` (status left ${job.status || '(blank)'})`}`);
    await activity(db, scope, 'field.proposal.signed', row.id, `${row.number} ${chosen.label} ${money(chosen.total_cents)}`);
    await emitEvent(db, scope, 'proposal.signed', row.contact_id, { proposal_id: Number(row.id), number: row.number, option: keys[0], options: keys, total_cents: chosen.total_cents, job_id: Number(job.id) });
    await emitEvent(db, scope, 'documents_contracts', row.contact_id, { status: 'signed', proposal_id: Number(row.id), number: row.number, job_id: Number(row.job_id) }); // GHL-487
    // The signed PDF is written after commit: a storage failure never undoes a recorded signature (spec: Error handling).
    db.after(() => renderSignedPdf(scope, Number(row.id), second ? null : { png, name, email, ip: input.ip || null, signed_at: sig.signed_at, hash: row.pdf_sha256 }));
    return { id: Number(row.id), status: 'signed', chosen_option: keys[0], chosen_options: keys, chosen_upgrades: upgradesByKey, total_cents: chosen.total_cents, signature_id: sig.id, job: { id: Number(job.id), status: quote ? 'Sold' : job.status, price_cents: chosen.total_cents } };
  });
}
async function signatureFor(scope, view, id = view.signature_id) {
  const rows = await listSignatures(scope, { kind: KIND, document_id: view.document_id });
  const s = rows.find(r => Number(r.id) === Number(id)) || (id === view.signature_id ? rows.at(-1) : null);
  if (!s) throw new Error('Signature row missing');
  return { png: await readSignaturePng(scope, s.id), name: s.signer_name, email: s.signer_email, ip: s.signer_ip, signed_at: s.signed_at, hash: s.sha256 };
}
// Renders Proposal-<id>-signed.pdf. On failure the proposal keeps pdf_error (the Proposal page shows a red banner with Retry).
export async function renderSignedPdf(scope, id, signature = null) {
  const pdfMod = await import('./pdf.js');
  const view = await viewIn(reader, scope, id);
  if (!view || view.status !== 'signed') return null;
  try {
    const sig = signature || await signatureFor(scope, view);
    const cosignature = view.cosignature_id ? await signatureFor(scope, view, view.cosignature_id) : null; // r12 BQ-28
    const bytes = await pdfMod.proposalPdf(await withPdfBusiness(scope, view, { drive_note: SIGNED_DRIVE_NOTE }), { signed: true, signature: sig, cosignature, at: view.signed_at, report: await reportBytes(scope, view), photos: await photosFor(scope, view), attachments: await attachmentBytes(scope, view.id) });
    const rel = pdfRel(scope.workspaceId, view.job.job_code, `Proposal-${id}-signed.pdf`);
    await writeStored(rel, bytes);
    const hash = sha256(bytes);
    await q('UPDATE field_proposals SET signed_pdf_path=?, signed_pdf_sha256=?, pdf_error=NULL WHERE id=?', [rel, hash, id]);
    // r6 photoai: mirror to Drive on the job queue. A queueing failure never undoes the stored PDF.
    try { await enqueueProposalMirror(scope, id); } catch { /* the proposal page offers Retry Drive copy */ }
    return { path: rel, sha256: hash };
  } catch (e) {
    await q('UPDATE field_proposals SET pdf_error=? WHERE id=?', [String(e.message || e).slice(0, 255), id]);
    return null;
  }
}
export async function retrySignedPdf(scope, { id }) {
  const v = await readProposal(scope, id);
  if (v.status !== 'signed') fail(409, 'Only a signed proposal has a signed PDF');
  const out = await renderSignedPdf(scope, v.id, null);
  if (!out) fail(500, (await readProposal(scope, id)).pdf_error || 'Signed PDF could not be written');
  return out;
}
export async function declineProposal(tkn, input) {
  const live = TOKEN.test(String(tkn || '')) ? await liveRef(DOC_TOKEN_SQL, tkn) : null;
  return tx(async db => {
    const row = await lockByToken(db, tkn, live);
    if (!row) fail(404, 'Proposal unavailable');
    const scope = scopeOfRow(row);
    if (row.status === 'declined') return { id: Number(row.id), status: 'declined' };
    if (row.status === 'signed') fail(409, 'Already signed');
    if (row.status === 'voided') fail(409, 'This proposal was voided'); // 915
    if (row.status === 'expired' || isExpired(row)) fail(410, 'This proposal has expired');
    const reason = str(input.reason, { max: 500, label: 'Reason' });
    await db.run("UPDATE field_proposals SET status='declined', declined_at=NOW(3), decline_reason=?, revision=revision+1 WHERE id=?", [reason || null, row.id]);
    await db.run("UPDATE crm_documents SET status='declined', responded_at=NOW(), updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [row.document_id]);
    await writeLog(db, scope, row.job_id, KIND, `Proposal ${row.number} declined by the customer${reason ? `: ${reason}` : ''}`);
    await activity(db, scope, 'field.proposal.declined', row.id, row.number);
    await emitEvent(db, scope, 'proposal.declined', row.contact_id, { proposal_id: Number(row.id), number: row.number, reason, job_id: Number(row.job_id) });
    await emitEvent(db, scope, 'documents_contracts', row.contact_id, { status: 'declined', proposal_id: Number(row.id), number: row.number, job_id: Number(row.job_id) }); // GHL-487
    return { id: Number(row.id), status: 'declined' };
  });
}

// ---------- change orders ----------
// A change order rides on a SIGNED proposal: a description, its own lines (qty × unit price; a negative unit price is a
// credit), the delta against the signed total, its own public token for /c/<token>, its own signature (kind 'change_order',
// document_id = the proposal's crm_documents row). Signing records and logs the delta; it never changes field_jobs.price_cents.
export const signedMoney = (c) => `${c < 0 ? '-' : '+'}${money(Math.abs(c))}`;
function signedCents(v, label) {
  const s = String(v ?? '').trim(); if (!s) return null;
  const neg = s.startsWith('-'); const c = centsOf(neg ? s.slice(1) : s, label);
  return c == null ? null : neg ? -c : c;
}
// Lines from JSON (`lines: [...]`) or from the editor's repeated fields (line_description / line_qty / line_unit / line_unit_price,
// and for the builder line_section / line_taxable). A line may carry `section` (a section id), `taxable` and `catalog_id`; its
// total is always computed here from qty and unit price (RX-w3-19), never read from the request.
export function coLines(input, { allowEmpty = false, max = CO_MAX_LINES } = {}) {
  let rows;
  if (Array.isArray(input.lines)) rows = input.lines;
  else if (typeof input.lines === 'string' && input.lines.trim().startsWith('[')) rows = parse(input.lines, []);
  else {
    const d = [].concat(input.line_description ?? []); const qy = [].concat(input.line_qty ?? []); const un = [].concat(input.line_unit ?? []); const up = [].concat(input.line_unit_price ?? []);
    const sc = [].concat(input.line_section ?? []); const tx = [].concat(input.line_taxable ?? []);
    rows = d.map((x, i) => ({ description: x, qty: qy[i], unit: un[i], unit_price: up[i], section: sc[i], taxable: tx[i] }));
  }
  const out = [];
  for (const r of rows || []) {
    const description = str(r.description, { max: 255, label: 'Line description' });
    if (!description) continue;
    const qty = r.qty == null || r.qty === '' ? 1 : Number(r.qty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 100000) fail(400, `Quantity for "${description}" must be a positive number`);
    const unitPrice = r.unit_price_cents != null && r.unit_price_cents !== '' ? Number(r.unit_price_cents) : signedCents(r.unit_price, `Unit price for "${description}"`);
    if (unitPrice == null || !Number.isSafeInteger(unitPrice)) fail(400, `Unit price for "${description}" is required`);
    const q3 = Math.round(qty * 1000) / 1000;
    const line = { description, qty: q3, unit: str(r.unit || 'each', { max: 20, label: 'Unit' }) || 'each', unit_price_cents: unitPrice, line_total_cents: lineTotalCents(q3, unitPrice) };
    const sec = String(r.section ?? '').trim(); if (/^s\d{1,3}$/.test(sec)) line.section = sec;
    if (r.taxable === true || r.taxable === 1 || ['1', 'true', 'on', 'yes'].includes(String(r.taxable ?? '').toLowerCase())) line.taxable = true;
    if (Number.isSafeInteger(Number(r.catalog_id)) && Number(r.catalog_id) > 0) line.catalog_id = Number(r.catalog_id);
    out.push(line);
  }
  if (!out.length && !allowEmpty) fail(400, 'Add at least one line');
  if (out.length > max) fail(400, `Use up to ${max} lines`);
  return out;
}
// The tax rate typed as a percent (blank = the proposal's own rate), 0 to 25 %, in basis points.
function coTaxBp(input, fallbackBp) {
  const raw = input.tax_rate_bp !== undefined && String(input.tax_rate_bp).trim() !== '' ? Number(input.tax_rate_bp)
    : input.tax_pct !== undefined && String(input.tax_pct).trim() !== '' ? Math.round(Number(String(input.tax_pct).replace(/[%\s]/g, '')) * 100) : Number(fallbackBp) || 0;
  if (!Number.isFinite(raw) || raw < 0 || raw > CO_MAX_TAX_BP) fail(400, 'Sales tax must be between 0% and 25%');
  return Math.round(raw);
}
export { coTaxBp };
export async function createChangeOrder(scope, input) {
  return tx(async db => {
    const p = await lockProposal(db, scope, input.proposal_id);
    if (p.status !== 'signed') fail(409, 'Change orders apply to a signed proposal');
    const description = str(input.description, { max: 5000, min: 1, label: 'Description' });
    // RX-w3-19: optional sections (names, in order) and a sales tax rate; neither given = the change order it always was.
    let sections = null;
    if (input.sections != null && input.sections !== '') {
      const names = Array.isArray(input.sections) ? input.sections : parse(input.sections, null);
      if (!Array.isArray(names)) fail(400, 'Sections must be a list');
      try { sections = normalizeSections(names.map((s2, i) => ({ id: `s${i + 1}`, name: typeof s2 === 'object' && s2 ? s2.name : s2, tax_rate_bp: s2?.tax_rate_bp }))); } catch (e) { fail(400, e.message); }
    }
    const lines = coLines(input).map((l, i) => ({ id: `l${i + 1}`, ...l, ...(sections && !sections.some(s2 => s2.id === l.section) ? { section: sections[0].id } : {}) }));
    await checkFieldLines(db, scope, p.job_id, lines);
    const taxBp = coTaxBp(input, p.tax_rate_bp);
    const totals = totalsOf({ sections, lines, tax_rate_bp: taxBp });
    if (Math.abs(totals.delta_cents) > MAX_DELTA) fail(400, 'This change is too large');
    const delta = totals.delta_cents;
    const doc = await db.get('SELECT number FROM crm_documents WHERE id=?', [p.document_id]);
    const n = Number((await db.get('SELECT COALESCE(MAX(number), 0) AS n FROM field_change_orders WHERE proposal_id=?', [p.id])).n) + 1;
    const r = await db.run('INSERT INTO field_change_orders (workspace_id, project_id, proposal_id, number, description, `lines`, delta_cents, public_token, sections, tax_rate_bp, subtotal_cents, tax_cents) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, p.id, n, description, JSON.stringify(lines), delta, null, sections ? JSON.stringify(sections) : null, taxBp, totals.subtotal_cents, totals.tax_cents]);
    await writeLog(db, scope, p.job_id, 'change_order', `Change order #${n} drafted on ${doc.number}: ${signedMoney(delta)}`);
    await activity(db, scope, 'field.change_order.created', r.insertId, `${doc.number} CO#${n}`);
    return { id: r.insertId, number: n, delta_cents: delta };
  });
}
const CO_SELECT = `SELECT co.*, p.job_id, p.document_id, p.options, p.chosen_option, p.status AS proposal_status, p.measure_id, d.number AS proposal_number, d.snapshot, d.contact_id,
  j.job_code, j.address, j.status AS job_status, c.name AS customer_name, c.email AS customer_email, ms.source AS measure_source, ms.image_scale IS NOT NULL AS measure_scaled
  FROM field_change_orders co JOIN field_proposals p ON p.id=co.proposal_id JOIN crm_documents d ON d.id=p.document_id JOIN field_jobs j ON j.id=p.job_id LEFT JOIN crm_contacts c ON c.id=j.contact_id LEFT JOIN field_measures ms ON ms.id=p.measure_id`;
function coViewOf(row) {
  const options = parse(row.options, []); const chosen = options.find(o => o.key === row.chosen_option);
  const original = chosen ? Number(chosen.total_cents) : 0; const snap = parse(row.snapshot, null); const delta = Number(row.delta_cents);
  // RX-w3-19: sections, tax and per-section subtotals. A change order with no sections is one implicit section, as before.
  const lines = withLineIds(parse(row.lines, [])); let sections = null; try { sections = normalizeSections(parse(row.sections, null)); } catch { sections = null; }
  const totals = totalsOf({ sections, lines, tax_rate_bp: Number(row.tax_rate_bp) || 0 });
  return {
    sections, grouped: totals.grouped, groups: totals.sections, tax_breakdown: totals.tax_breakdown, subtotal_cents: totals.subtotal_cents, tax_rate_bp: totals.tax_rate_bp, tax_cents: totals.tax_cents,
    editable: row.status === 'draft',
    id: Number(row.id), proposal_id: Number(row.proposal_id), number: Number(row.number), proposal_number: row.proposal_number, proposal_path: null, public_token: row.public_token ?? null, public_path: row.public_token ? `/c/${row.public_token}` : null,
    description: row.description, lines, delta_cents: delta, original_total_cents: original, new_total_cents: original + delta, option_label: chosen?.label || row.chosen_option,
    status: row.status, can_sign: row.status === 'sent', signature_id: row.signature_id ?? null, pdf_path: row.pdf_path, pdf_sha256: row.pdf_sha256, drive_file_id: row.drive_file_id ?? null, drive_note: DRIVE_NOTE,
    business: snap?.business || null, customer: snap?.customer || { name: row.customer_name || '', email: row.customer_email || '' },
    measure_id: row.measure_id ?? null, imagery: usesImagery(row.measure_id ?? null, row.measure_source ?? null, row.measure_scaled),
    job: { id: Number(row.job_id), job_code: row.job_code, address: row.address || '', status: row.job_status, customer_name: row.customer_name || '' },
    created_at: row.created_at, sent_at: row.sent_at, signed_at: row.signed_at,
  };
}
export async function readChangeOrder(scope, id) {
  const row = await one(`${CO_SELECT} WHERE co.id=? AND co.workspace_id=? AND co.project_id=?`, [idOf(id, 'Change order'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Change order not found');
  await requireJobAccess(scope, row.job_id, 'Change order not found'); // r11
  return coViewOf(row);
}
export async function publicChangeOrder(tkn) {
  if (!TOKEN.test(String(tkn || ''))) return null;
  const row = await one(`${CO_SELECT} WHERE co.id=${CO_TOKEN_SQL} AND co.status<>'draft'`, [hashToken(tkn)]);
  return row ? coViewOf({ ...row, public_token: tkn }) : null;
}
export async function sendChangeOrder(scope, input) {
  const pdfMod = await import('./pdf.js');
  return tx(async db => {
    const row = await db.get(`${CO_SELECT} WHERE co.id=? AND co.workspace_id=? AND co.project_id=? FOR UPDATE`, [idOf(input.id, 'Change order'), scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Change order not found');
    await requireJobAccess(scope, row.job_id, 'Change order not found'); // r11 (PR #113 review)
    if (row.status !== 'draft') fail(409, 'This change order was already shared');
    await checkFieldLines(db, scope, row.job_id, parse(row.lines, []));
    if (!parse(row.lines, []).length) fail(409, 'Add at least one line before sharing this change order'); // RX-w3-19: a draft can be emptied while it is built
    await db.run("UPDATE field_change_orders SET status='sent', sent_at=NOW(3) WHERE id=?", [row.id]);
    const view = coViewOf(await db.get(`${CO_SELECT} WHERE co.id=?`, [row.id]));
    const bytes = await pdfMod.changeOrderPdf(view, { signed: false, at: view.sent_at });
    const hash = sha256(bytes);
    const rel = pdfRel(scope.workspaceId, view.job.job_code, `ChangeOrder-${row.id}.pdf`);
    await writeStored(rel, bytes);
    await db.run('UPDATE field_change_orders SET pdf_path=?, pdf_sha256=? WHERE id=?', [rel, hash, row.id]);
    await writeLog(db, scope, row.job_id, 'change_order', `Change order #${row.number} on ${row.proposal_number} ready to share: ${signedMoney(view.delta_cents)} (new total ${money(view.new_total_cents)})`);
    const linkToken = await mintLink(scope, 'change_order', row.id, { source: 'send', run: (sql, args) => db.run(sql, args) });
    return { id: Number(row.id), status: 'sent', public_path: `/c/${linkToken}`, pdf_sha256: hash };
  });
}
// A new customer link for a proposal that is already shared. Links are shown once, so this is how staff get one again;
// earlier links keep working (the customer may already hold one). Returns the address once.
export async function proposalLink(scope, input = {}) {
  const p = await one('SELECT id, document_id, job_id, status FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.id ?? input.proposal_id, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Proposal not found');
  await requireJobAccess(scope, p.job_id, 'Proposal not found');
  if (p.status === 'draft') fail(409, 'Send the proposal first: a draft has no customer link.');
  const t = await mintLink(scope, 'document', p.document_id, { source: 'staff' });
  return { id: Number(p.id), public_path: `/p/${t}` };
}
// The same for a change order that is already shared.
export async function changeOrderLink(scope, input = {}) {
  const row = await one(`${CO_SELECT} WHERE co.id=? AND co.workspace_id=? AND co.project_id=?`, [idOf(input.id ?? input.co_id, 'Change order'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Change order not found');
  await requireJobAccess(scope, row.job_id, 'Change order not found');
  if (row.status === 'draft') fail(409, 'Make the change order ready to share first.');
  const t = await mintLink(scope, 'change_order', row.id, { source: 'staff' });
  return { id: Number(row.id), public_path: `/c/${t}` };
}
// Public: the customer opens change order #n from their proposal page. The proposal token proves the right to see it;
// a fresh change-order link is made for the visit (earlier ones are untouched) and the caller redirects to it.
export async function openChangeOrderFromProposal(tkn, n) {
  if (!TOKEN.test(String(tkn || ''))) return null;
  const row = await one(`SELECT p.id, p.workspace_id, p.project_id FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id WHERE d.id=${DOC_TOKEN_SQL} AND p.status<>'draft'`, [hashToken(tkn)]);
  if (!row) return null;
  const co = await one("SELECT id FROM field_change_orders WHERE proposal_id=? AND workspace_id=? AND project_id=? AND number=? AND status<>'draft'", [row.id, row.workspace_id, row.project_id, Number(n) || 0]);
  if (!co) return null;
  const t = await mintLink({ workspaceId: row.workspace_id, projectId: row.project_id, userId: null }, 'change_order', co.id, { source: 'portal' });
  return `/c/${t}`;
}
export async function signChangeOrder(tkn, input) {
  const live = TOKEN.test(String(tkn || '')) ? await liveRef(CO_TOKEN_SQL, tkn) : null; // then lock by id (see lockByToken)
  return tx(async db => {
    if (!TOKEN.test(String(tkn || ''))) fail(404, 'Change order unavailable');
    let found = live ? await db.get(`${CO_SELECT} WHERE co.id=? AND co.status<>'draft' FOR UPDATE`, [live]) : null;
    if (found && !(await linkStillLive(db, 'change_order', found.workspace_id, live, tkn))) found = null; // revoked while we waited for the lock
    if (!found) fail(404, 'Change order unavailable');
    const row = { ...found, public_token: tkn };
    const scope = scopeOfRow(row);
    if (row.status === 'signed') fail(409, 'Already signed');
    if (row.status === 'declined') fail(409, 'This change order was declined');
    if (!agreed(input.agree)) fail(400, 'Please tick "I agree" to sign');
    if (!row.pdf_sha256 || String(input.hash || '') !== String(row.pdf_sha256)) fail(400, 'This change order changed since you opened it. Reload the page and sign again.');
    const png = parseSignaturePng(input.signature_png);
    const name = str(input.name, { max: 120, min: 2, label: 'Full name' });
    const email = input.email ? str(input.email, { max: 190, label: 'Email' }) : null;
    const sig = await signDocument(scope, { kind: 'change_order', document_id: row.document_id, signer: { name, email, ip: input.ip || null, user_agent: input.user_agent || null }, png, hash: row.pdf_sha256, strokes: input.signature_strokes }, db); // 117
    await db.run("UPDATE field_change_orders SET status='signed', signed_at=?, signature_id=? WHERE id=?", [sig.signed_at, sig.id, row.id]);
    const view = coViewOf({ ...row, status: 'signed', signed_at: sig.signed_at, signature_id: sig.id });
    await writeLog(db, scope, row.job_id, 'change_order', `Change order #${row.number} signed by ${name}: ${signedMoney(view.delta_cents)} (job price unchanged; signed total now ${money(view.new_total_cents)})`);
    await activity(db, scope, 'field.change_order.signed', row.id, `${row.proposal_number} CO#${row.number}`);
    db.after(() => renderSignedChangeOrderPdf(scope, Number(row.id), { png, name, email, ip: input.ip || null, signed_at: sig.signed_at, hash: row.pdf_sha256 }));
    return { id: Number(row.id), status: 'signed', delta_cents: view.delta_cents, new_total_cents: view.new_total_cents };
  });
}
// After commit: ChangeOrder-<id>-signed.pdf replaces pdf_path; pdf_sha256 keeps the hash the signer saw.
async function renderSignedChangeOrderPdf(scope, id, signature) {
  const pdfMod = await import('./pdf.js');
  const row = await one(`${CO_SELECT} WHERE co.id=?`, [id]);
  if (!row) return;
  const view = coViewOf(row);
  try {
    const bytes = await pdfMod.changeOrderPdf(view, { signed: true, signature, at: view.signed_at });
    const rel = pdfRel(scope.workspaceId, view.job.job_code, `ChangeOrder-${id}-signed.pdf`);
    await writeStored(rel, bytes);
    await q('UPDATE field_change_orders SET pdf_path=? WHERE id=?', [rel, id]);
  } catch (e) { console.error('change order signed PDF failed:', e.message); }
}

// ---- r13-sales ----
// Roofr #33: view tracking for the /p link Marcos shares by hand. One customer open = view_count + 1, first_viewed_at
// set once, last_viewed_at every time. Not counted: a signed-in member of the proposal's own workspace (the owner's
// preview), a HEAD request, and link-preview fetchers (a text app unfurling the link is not the customer reading it).
// Nothing is sent to anyone and no outside service is called.
export const PREVIEW_BOTS = /facebookexternalhit|facebot|slackbot|twitterbot|whatsapp|telegrambot|discordbot|linkedinbot|skypeuripreview|embedly|bingpreview|googlebot|bingbot|applebot|iframely|pinterest|redditbot|vkshare|xing-contenttabreceiver|preview/i;
export function countsAsView({ method = 'GET', userAgent = '', staffWorkspaceId = null, workspaceId = null } = {}) {
  if (String(method).toUpperCase() !== 'GET') return false;
  if (staffWorkspaceId != null && workspaceId != null && Number(staffWorkspaceId) === Number(workspaceId)) return false;
  return !PREVIEW_BOTS.test(String(userAgent || ''));
}
export async function proposalWorkspaceByToken(tkn) {
  if (!TOKEN.test(String(tkn || ''))) return null;
  const r = await one(`SELECT p.workspace_id FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id WHERE d.id=${DOC_TOKEN_SQL} AND p.status<>'draft'`, [hashToken(tkn)]);
  return r ? Number(r.workspace_id) : null;
}
export async function recordView(tkn) {
  if (!TOKEN.test(String(tkn || ''))) return { counted: false };
  // R5a (Roofr #131): the FIRST counted open pushes to the people on the job. The claim is its own conditional UPDATE, so two
  // simultaneous first opens cannot both win it (only one sees affectedRows 1); every later open skips the push.
  const claim = await q(`UPDATE field_proposals p JOIN crm_documents d ON d.id=p.document_id SET p.first_viewed_at=NOW(3)
    WHERE d.id=${DOC_TOKEN_SQL} AND p.status<>'draft' AND p.first_viewed_at IS NULL`, [hashToken(tkn)]);
  const first = Number(claim.affectedRows || 0) > 0;
  const r = await q(`UPDATE field_proposals p JOIN crm_documents d ON d.id=p.document_id
    SET p.view_count=p.view_count+1, p.first_viewed_at=COALESCE(p.first_viewed_at, NOW(3)), p.last_viewed_at=NOW(3)
    WHERE d.id=${DOC_TOKEN_SQL} AND p.status<>'draft'`, [hashToken(tkn)]);
  const counted = Number(r.affectedRows || 0) > 0;
  if (first && counted) await pushFirstView(tkn).catch((e) => console.error('proposal view push failed:', e.message)); // best effort; never fails the page
  return { counted, first_view: first && counted };
}
// Who hears about a proposal open: the person who made it and the logins assigned to its job (field_job_assignments, and the
// job people list); owners and admins when nobody is. notify() applies each user's own in-app/quiet choice (crm_notification_prefs,
// push_prefs) and the push job re-checks money and assigned-only visibility per recipient, so a disabled user gets nothing.
// No amount is ever in the text.
async function pushFirstView(tkn) {
  const p = await one(`SELECT p.id, d.number, p.job_id, p.workspace_id, p.project_id, p.created_by, c.name AS customer_name, j.job_code
    FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id JOIN field_jobs j ON j.id=p.job_id LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE d.id=${DOC_TOKEN_SQL}`, [hashToken(tkn)]);
  if (!p) return;
  const { notify, managers } = await import('../crm/notifications.js');
  const ids = new Set();
  if (p.created_by) ids.add(Number(p.created_by));
  for (const r of await q('SELECT user_id FROM field_job_assignments WHERE job_id=? AND workspace_id=? AND user_id IS NOT NULL', [p.job_id, p.workspace_id]).catch(() => [])) ids.add(Number(r.user_id));
  for (const r of await q('SELECT user_id FROM field_job_people WHERE job_id=? AND workspace_id=? AND user_id IS NOT NULL', [p.job_id, p.workspace_id]).catch(() => [])) ids.add(Number(r.user_id));
  if (!ids.size) for (const id of await managers(p.workspace_id)) ids.add(Number(id));
  const who = String(p.customer_name || '').trim() || p.job_code;
  await notify({ workspaceId: Number(p.workspace_id), projectId: Number(p.project_id) }, [...ids], { kind: 'proposal_viewed', title: `${who} opened proposal ${p.number}`, body: `Job ${p.job_code}`, url: `/field/proposal?project=${p.project_id}&id=${p.id}&job=${p.job_id}` });
}

// Roofr #46: attach a File Manager document (/field/documents) to a draft proposal. The bytes go through addAttachment
// exactly like an upload (starts with %PDF-, loads with pdf-lib, 10 MB and 5 files per proposal), so the attachment is
// appended to the proposal PDF at send time and the hash the customer signs covers it. The document must be readable by
// this login (documents.view, owner-only files for the owner or an admin, assigned-only job rules) and sit on the
// proposal's job or at project level.
// L5 RX-w2-46: the draft proposal and the File Manager document a login may use, with every rule in one place (permission, job access, owner-only,
// archived, same job or project level). Used by the PDF attachment and the photo paths below.
async function usableDocument(scope, input) {
  const team = await import('./team.js');
  if (!(await team.can(scope, 'documents.view'))) fail(403, 'Attaching a File Manager document needs the "documents.view" permission.');
  const p = await one('SELECT id, job_id, status FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.id, 'Proposal'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Proposal not found');
  await requireJobAccess(scope, p.job_id, 'Proposal not found');
  if (p.status !== 'draft') fail(409, 'This proposal was sent. Attachments are frozen with it; create a new proposal to change them.');
  const doc = await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.document_id, 'Document'), scope.workspaceId, scope.projectId]);
  if (!doc) fail(404, 'Document not found');
  if (doc.access === 'owner' && !['owner', 'admin'].includes(String(scope.role || ''))) fail(404, 'Document not found');
  if (doc.job_id != null) {
    await requireJobAccess(scope, doc.job_id, 'Document not found');
    if (Number(doc.job_id) !== Number(p.job_id)) fail(400, 'That document belongs to another job. Attach a document from this job or from the project level.');
  }
  return { p, doc };
}
// Roofr #46 (r13) and L5 RX-w2-46: use a File Manager document in a draft proposal. A PDF becomes an attachment (the bytes go through addAttachment
// exactly like an upload: starts with %PDF-, loads with pdf-lib, 20 MB, 5 files and 50 MB per proposal) and a section of the list (RX-w3-27). A JPEG or
// PNG image becomes a photo of the proposal (addDocumentPhoto). Anything else is refused like a non-PDF upload.
export async function attachDocument(scope, input) {
  const { p, doc } = await usableDocument(scope, input);
  if (DOCUMENT_PHOTO_MIMES.includes(doc.mime)) return addDocumentPhoto(scope, { id: p.id, document_id: doc.id });
  if (Number(doc.size_bytes) > MAX_ATTACHMENT_BYTES) fail(413, `An attachment must be ${MAX_ATTACHMENT_BYTES / 1048576} MB or less (${doc.name} is larger)`);
  const { documentBytes } = await import('./documents.js');
  const bytes = await documentBytes(doc);
  if (!bytes) fail(409, `The file for ${doc.name} is not available on this server yet (not cached and not on Drive).`);
  const out = await addAttachment(scope, { id: p.id, attachment: { buffer: bytes, filename: doc.name } });
  await q('UPDATE field_proposal_attachments SET document_id=? WHERE id=?', [doc.id, out.id]);
  return { ...out, document_id: Number(doc.id) };
}
// The edits JSON of a proposal with its photo list replaced. Everything else in option_edits (options, settings) stays as it was.
const editsWith = (raw, ids) => {
  const e = editsOf(raw); const settings = { ...(e.settings || {}) };
  if (ids.length) settings.document_photos = ids; else delete settings.document_photos;
  return JSON.stringify({ options: e.options, ...(Object.keys(settings).length ? { settings } : {}) });
};
// L5 RX-w2-46: add a File Manager image to a draft proposal as a photo. JPEG or PNG, 10 MB, six at most; it is checked by its bytes (a container the
// photo code can clean, and a PNG passes the decompression gate), never by the name. The proposal keeps the document id, not a copy.
async function checkPhotoDocument(doc) {
  if (Number(doc.size_bytes) > MAX_DOCUMENT_PHOTO_BYTES) fail(413, `A photo must be ${MAX_DOCUMENT_PHOTO_BYTES / 1048576} MB or less (${doc.name} is larger)`);
  const { documentBytes } = await import('./documents.js');
  const bytes = await documentBytes(doc);
  if (!bytes) fail(409, `The file for ${doc.name} is not available on this server yet (not cached and not on Drive).`);
  let photo;
  try { photo = await usablePhoto(bytes, doc.mime); }
  catch (e) { fail(e.status || 400, `${doc.name} cannot be used: ${e.message}`); }
  if (!photo) fail(400, `${doc.name} is not a readable JPEG, PNG, or HEIC image.`);
}
export async function addDocumentPhoto(scope, input) {
  const { p, doc } = await usableDocument(scope, { id: input.id, document_id: input.document_id });
  if (!DOCUMENT_PHOTO_MIMES.includes(doc.mime)) fail(400, 'Only JPEG, PNG, and HEIC images can be added as photos.');
  await checkPhotoDocument(doc);
  return tx(async db => {
    const row = await lockProposal(db, scope, p.id);
    if (row.status !== 'draft') fail(409, 'This proposal was sent. Attachments are frozen with it; create a new proposal to change them.');
    const ids = documentPhotosOf(editsOf(row.option_edits));
    if (ids.includes(Number(doc.id))) fail(409, `${doc.name} is already a photo on this proposal.`);
    if (ids.length >= MAX_DOCUMENT_PHOTOS) fail(400, `A proposal takes at most ${MAX_DOCUMENT_PHOTOS} photos from the File Manager`);
    await db.run('UPDATE field_proposals SET option_edits=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [editsWith(row.option_edits, [...ids, Number(doc.id)]), row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, KIND, `Proposal #${row.id}: added photo ${doc.name} from the File Manager`);
    return { photo: true, document_id: Number(doc.id), name: doc.name, proposal_id: Number(row.id), revision: Number(row.revision) + 1 };
  });
}
export async function removeDocumentPhoto(scope, input) {
  return tx(async db => {
    const row = await lockProposal(db, scope, input.id);
    if (row.status !== 'draft') fail(409, 'This proposal was sent. Attachments are frozen with it.');
    const did = idOf(input.document_id, 'Document');
    const ids = documentPhotosOf(editsOf(row.option_edits));
    if (!ids.includes(did)) fail(404, 'That photo is not on this proposal');
    await db.run('UPDATE field_proposals SET option_edits=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [editsWith(row.option_edits, ids.filter(x => x !== did)), row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id, KIND, `Proposal #${row.id}: removed a File Manager photo`);
    return { removed: true, document_id: did, revision: Number(row.revision) + 1 };
  });
}
// The File Manager photos of a proposal for the builder: id and name, only files this login may still read.
export async function documentPhotoList(scope, proposal) {
  const ids = (proposal.document_photos || []).map(Number);
  if (!ids.length) return [];
  const owner = ['owner', 'admin'].includes(String(scope.role || ''));
  const rows = await q(`SELECT id, name, access FROM field_documents WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
  return ids.map(id => rows.find(r => Number(r.id) === id)).filter(r => r && (owner || r.access !== 'owner')).map(r => ({ id: Number(r.id), name: r.name }));
}
// The File Manager files this login may add to a proposal: PDFs (attachments) and JPEG or PNG images (photos) of the job and the project level, newest first.
export async function attachableDocuments(scope, proposal) {
  const team = await import('./team.js');
  if (!(await team.can(scope, 'documents.view'))) return [];
  const owner = ['owner', 'admin'].includes(String(scope.role || ''));
  const rows = await q(`SELECT id, name, size_bytes, job_id, access, mime FROM field_documents WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND (job_id=? OR job_id IS NULL)${owner ? '' : " AND access<>'owner'"}
    AND (mime='application/pdf' OR name LIKE '%.pdf' OR mime IN ('image/jpeg','image/png','image/heic','image/heif')) ORDER BY created_at DESC, id DESC LIMIT 100`, [scope.workspaceId, scope.projectId, proposal.job.id]);
  const added = new Set((proposal.document_photos || []).map(Number));
  return rows.map(r => {
    const image = DOCUMENT_PHOTO_MIMES.includes(r.mime);
    return { id: Number(r.id), name: r.name, size_bytes: Number(r.size_bytes), job_level: r.job_id != null, kind: image ? 'image' : 'pdf', added: image && added.has(Number(r.id)), too_big: Number(r.size_bytes) > (image ? MAX_DOCUMENT_PHOTO_BYTES : MAX_ATTACHMENT_BYTES) };
  });
}
// ---- end r13-sales ----
