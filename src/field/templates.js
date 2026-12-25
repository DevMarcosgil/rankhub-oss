// src/field/templates.js — Good / Better / Best proposal templates (migration 092, Roofr stage C, contracts section 5).
// A template lists catalog items per option and prices each option by margin (price = cost / (1 - rate)) or markup
// (price = cost x (1 + rate)). An option with an item that has no cost is incomplete: no total is produced and the
// proposals lane refuses to send it. Exported names say "ProposalTemplate" so they never collide with the checklist
// templates in src/field/store.js. priceOption, priceOf, renderTags, costGaps and totalsFromInput are pure (no DB).
import { q, one } from '../db.js';
import { computeProposalLineTotalCents } from './roofr-proposal-rounding.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { MEASURE_KEYS, MEASURE_GROUPS, quantityOf, itemKeysOf, wasteFor, bandOf, catalogById, lineTaxes } from './catalog.js';
import { linkAreas } from './geometry.js';
import { resolveSections, coverInput, applyOp } from './proposal-sections.js'; // Roofr lane H: sections + cover on the template

export const OPTIONS = ['good', 'better', 'best'];
export const OPTION_LABELS = { good: 'Good', better: 'Better', best: 'Best' };
export const ROOF_KINDS = ['shingle', 'flat', 'metal', 'repair'];
export const PRICING = ['margin', 'markup'];
export const MAX_MARGIN_BP = 9500;
export const MAX_MARKUP_BP = 100000;
export const MERGE_TAGS = ['customer', 'first_name', 'last_name', 'address', 'squares', 'job_id', 'company', 'today', 'insurance_carrier', 'policy_number', 'claim_number', 'adjuster_name'];
// Roofr lane H (RX-w3-25): the tags grouped for the "Insert field" picker. An insurance tag with no claim on the job stays as typed.
export const TAG_GROUPS = [
  { group: 'Customer', tags: [['customer', 'Customer full name'], ['first_name', 'First name'], ['last_name', 'Last name'], ['company', 'Company']] },
  { group: 'Job details', tags: [['address', 'Job address'], ['squares', 'Squares'], ['job_id', 'Job number'], ['today', "Today's date"]] },
  { group: 'Insurance', tags: [['insurance_carrier', 'Carrier'], ['policy_number', 'Policy number'], ['claim_number', 'Claim number'], ['adjuster_name', 'Adjuster']] },
];
export const PREVIEW_KEYS = [...MEASURE_KEYS, 'pitch'];
const OPT = '`option`'; // reserved word: always backticked in SQL

function pickIn(v, list, label) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!list.includes(s)) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return s;
}

// {{tag}} → ctx[tag] for the eight merge tags. Unknown tags, and known tags with no value, stay as typed so a
// preview shows what is missing. One pass: a value that itself looks like a tag is never expanded again.
export function renderTags(text, ctx = {}) {
  return String(text ?? '').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (all, k) => (MERGE_TAGS.includes(k) && ctx[k] != null && String(ctx[k]) !== '' ? String(ctx[k]) : all));
}

export function priceOf(costCents, pricing, rateBp) {
  const c = Number(costCents);
  const r = Number(rateBp);
  if (!Number.isInteger(r) || r < 0) fail(400, 'Rate must be a whole number of basis points, 0 or more');
  if (pricing === 'margin') {
    if (r >= 10000) fail(400, 'Margin must be under 100%');
    return Math.round(c * 10000 / (10000 - r));
  }
  if (pricing === 'markup') return Math.round(c * (10000 + r) / 10000);
  return fail(400, 'Pricing must be margin or markup');
}

// Prices one option. itemsById maps catalog id → catalog item (catalogById). Labor with a pitch band counts only when
// the band matches the predominant pitch; an unknown pitch makes banded items incomplete rather than dropping them.
// wastePct (Roofr lane 1, the proposal's waste) replaces the waste % of material priced by roof area; null leaves every item's own.
// round (RF-03, the proposal's "Round quantities" switch, default on): adjusted quantity = ceil(qty × (1 + waste)), else 2 dp.
export function priceOption(template, option, totals = {}, itemsById = new Map(), wastePct = null, { round = true } = {}) {
  const key = pickIn(option, OPTIONS, 'Option');
  const opt = template.options?.[key] || { label: OPTION_LABELS[key], pricing: 'margin', rate_bp: null };
  const band = bandOf(totals?.predominant_pitch);
  const lines = [];
  const incomplete = [];
  const unquantified = []; // roof parts: mapped items with no measured field yet (kept visible so a quantity can be typed on the line)
  const skipped = [];
  const rows = (template.items || []).filter(i => i.option === key).sort((a, b) => Number(a.sort) - Number(b.sort) || Number(a.id) - Number(b.id));
  for (const ti of rows) {
    const item = itemsById.get(Number(ti.catalog_id));
    if (!item) { incomplete.push(`Item #${ti.catalog_id} (not in the catalog)`); continue; }
    if (!Number(item.active)) { incomplete.push(`${item.name} (archived)`); continue; }
    if (item.pitch_band && item.pitch_band !== 'any') {
      if (!band) { incomplete.push(`${item.name} (pitch unknown)`); continue; }
      if (item.pitch_band !== band) { skipped.push(item.name); continue; }
    }
    const mode = item.type === 'material' && ti.rounding_mode;
    const qr = quantityOf(item, totals, { override: ti.qty_override, waste: wasteFor(item, wastePct), round: mode ? false : round });
    if (qr == null) { incomplete.push(`${item.name} (no ${itemKeysOf(item).join(' + ') || item.measure_key} measured)`); unquantified.push({ catalog_id: Number(item.id), name: item.name, type: item.type, unit: item.unit, keys: itemKeysOf(item), unit_cost_cents: item.cost_cents == null ? null : Number(item.cost_cents) }); continue; }
    const unitCost = item.cost_cents == null ? null : Number(item.cost_cents);
    // A typed quantity already includes any intended waste. Measured quantities still use the catalog/line waste.
    const rounded = mode ? computeProposalLineTotalCents({
      rawQty: qr.each ? qr.quantity : qr.quantity * (1 + qr.waste_pct / 100), unitPriceCents: unitCost, roundingMode: mode,
    }) : null;
    const qty = rounded ? rounded.billed_qty : qr.adjusted;
    if (qty === 0) { if (ti.picked) unquantified.push({ catalog_id: Number(item.id), name: item.name, type: item.type, unit: item.unit, keys: itemKeysOf(item), unit_cost_cents: item.cost_cents == null ? null : Number(item.cost_cents), zero: true }); continue; } // a part ticked by hand stays visible at 0 measured, so a quantity can be typed
    if (unitCost == null) incomplete.push(item.name);
    // r13 Roofr #47: an item with named tax rates gets base = round(qty x unit cost) plus one rounded amount per rate
    // (the older single tax_pct rides along as "Purchase tax"), frozen on the line; without named rates nothing changes.
    const named = Array.isArray(item.tax_rates) && item.tax_rates.length ? [...item.tax_rates, ...(Number(item.tax_pct) > 0 ? [{ name: 'Purchase tax', rate_bp: Math.round(Number(item.tax_pct) * 100) }] : [])] : null;
    const baseCost = rounded?.total_cents ?? Math.round(qty * unitCost);
    const taxes = named && unitCost != null ? lineTaxes(baseCost, named) : null;
    const withPurchaseTax = Math.round((rounded ? baseCost : qty * unitCost) * (1 + Number(item.tax_pct || 0) / 100));
    lines.push({
      catalog_id: Number(item.id), name: item.name, type: item.type, unit: item.unit, measure_key: item.measure_key, measure_keys: qr.keys, supplier: item.supplier ?? null, sku: item.sku ?? null,
      ...(rounded ? { source_qty: rounded.raw_qty, rounding_mode: rounded.rounding_mode } : {}),
      qty, quantity: qr.quantity_2dp, qty_text: rounded ? `${qr.text} · Bill ${qty} ${item.unit || 'units'}` : qr.text,
      unit_cost_cents: unitCost, cost_cents: unitCost == null ? null : taxes ? baseCost + taxes.reduce((a, t) => a + t.cents, 0) : withPurchaseTax,
      price_cents: null, unit_price_cents: null, ...(taxes ? { taxes } : {}), ...(item.category ? { category: item.category } : {}), ...(ti.section ? { section: String(ti.section) } : {}),
    });
  }
  const rate = opt.default_on === false || opt.rate_bp == null ? null : Number(opt.rate_bp); // RX-w3-32: Default % switched off = no default rate (the template reader sets default_on; proposals' synthetic option never does)
  const out = {
    option: key, label: opt.label, pricing: opt.pricing, rate_bp: rate, band, lines, skipped, incomplete, unquantified,
    missing_rate: rate == null, empty: !lines.length && !incomplete.length, ready: false,
    cost_cents: null, price_cents: null, effective_margin_bp: null, below_min_margin: false,
  };
  if (incomplete.length || out.missing_rate || !lines.length) return out;
  const C = lines.reduce((a, l) => a + l.cost_cents, 0);
  const P = priceOf(C, opt.pricing, rate);
  // Each line gets the floor of its exact share of P; the leftover cents go one at a time to the largest
  // fractional remainders (ties: higher cost first). Never negative, always sums to P. BigInt avoids overflow.
  const bigC = BigInt(C || 1); const bigP = BigInt(P);
  const shares = lines.map((l, i) => { const n = BigInt(l.cost_cents) * bigP; return { l, i, floor: Number(n / bigC), rem: n % bigC }; });
  let left = P - shares.reduce((a, x) => a + x.floor, 0);
  for (const x of shares) x.l.price_cents = x.floor;
  shares.sort((a, b) => (a.rem === b.rem ? (b.l.cost_cents - a.l.cost_cents || a.i - b.i) : (a.rem > b.rem ? -1 : 1)));
  for (const x of shares) { if (left <= 0) break; x.l.price_cents += 1; left -= 1; }
  for (const l of lines) l.unit_price_cents = Math.round(l.price_cents / l.qty);
  out.cost_cents = C;
  out.price_cents = P;
  out.effective_margin_bp = P > 0 ? Math.round((P - C) * 10000 / P) : 0;
  out.below_min_margin = belowMinimum(template, opt, out);
  out.ready = true;
  return out;
}

// R5a (Roofr #74): lines grouped under a section name set on the template item, with one subtotal per section. Pure.
// Returns null when no line names a section, so a proposal without sections renders exactly as before. Lines without a
// name collect in one unnamed group (name ''), so the group subtotals always add up to the option subtotal in integer
// cents (every line's line_total_cents already sums to it). A group with an unpriced line has subtotal_cents null.
// Groups keep the order their first line appears in; hidden lines (show:false) count in the subtotal like they do in the
// option total, but the customer pages list only the shown ones.
export const SECTION_MAX = 80;
export function groupBySection(lines) {
  const list = Array.isArray(lines) ? lines : [];
  if (!list.some(l => String(l?.section || '').trim())) return null;
  const groups = new Map();
  for (const l of list) {
    const name = String(l?.section || '').trim();
    if (!groups.has(name)) groups.set(name, { name, lines: [], subtotal_cents: 0 });
    const g = groups.get(name);
    g.lines.push(l);
    g.subtotal_cents = g.subtotal_cents == null || l.line_total_cents == null ? null : g.subtotal_cents + Number(l.line_total_cents);
  }
  return [...groups.values()];
}

// RX-w3-32: the minimum for one option of a template. Minimum switched off = never flagged; an option's own minimum (typed in its
// profit type: margin on price, markup on cost) beats the template-wide minimum margin; neither set = as before.
function belowMinimum(template, opt, out) {
  if (opt.min_on === false) return false;
  if (opt.min_rate_bp != null) {
    const have = opt.pricing === 'markup' ? (out.cost_cents > 0 ? Math.round((out.price_cents - out.cost_cents) * 10000 / out.cost_cents) : null) : out.effective_margin_bp;
    return have != null && have < Number(opt.min_rate_bp);
  }
  return template.min_margin_bp != null && out.effective_margin_bp < Number(template.min_margin_bp);
}

// Per option, the item names that block a price whatever the roof: no cost yet, or archived since being added.
export function costGaps(template) {
  const out = Object.fromEntries(OPTIONS.map(o => [o, []]));
  for (const i of template.items || []) {
    if (!out[i.option]) continue;
    if (!Number(i.active)) out[i.option].push(`${i.name} (archived)`);
    else if (i.cost_cents == null) out[i.option].push(i.name);
  }
  return out;
}

// Preview totals from typed numbers (the template editor's "Price the options" form). null when nothing was typed.
export function totalsFromInput(input = {}) {
  const t = {};
  let any = false;
  for (const k of MEASURE_KEYS) {
    const v = input[k];
    if (v == null || String(v).trim() === '') continue;
    const n = Number(String(v).replace(/,/g, ''));
    if (!Number.isFinite(n) || n < 0 || n > 1000000) fail(400, `${k} must be a number, 0 or more`);
    t[k] = n;
    any = true;
  }
  // RF-01: the area group is linked (pitched / flat in sq ft or squares; the old area_sqft / squares pair counts as pitched).
  if ([...MEASURE_GROUPS.sqft, ...MEASURE_GROUPS.squares].some(k => t[k] != null)) Object.assign(t, linkAreas(t));
  if (input.pitch != null && String(input.pitch).trim() !== '') {
    const p = Number(String(input.pitch).split('/')[0]);
    if (!Number.isInteger(p) || p < 0 || p > 18) fail(400, 'Pitch must be a whole number from 0 to 18 (rise per 12)');
    t.predominant_pitch = `${p}/12`;
    any = true;
  }
  return any ? t : null;
}

// ---------- store ----------
const TEXT_MAX = 20000;
const TPL_COLS = ['name', 'roof_kind', 'intro', 'terms', 'warranty', 'cover_photo_id', 'show_qty', 'show_unit_price', 'min_margin_bp', 'cover_layout', 'cover_title', 'sections'];

// A checkbox posts a hidden 0 then a 1 when ticked; the last value wins.
function boolOf(v) {
  const last = Array.isArray(v) ? v[v.length - 1] : v;
  return last === true || last === 1 || /^(1|true|on|yes)$/i.test(String(last ?? '')) ? 1 : 0;
}
// <key>_bp (whole basis points) or <key>_pct (percent, 2 decimals). Blank → null (not set).
function bpOf(input, key, max, label) {
  const asBp = input[`${key}_bp`] !== undefined;
  const raw = asBp ? input[`${key}_bp`] : input[`${key}_pct`];
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number(String(raw).trim().replace(/%$/, ''));
  const v = asBp ? n : Math.round(n * 100);
  if (!Number.isFinite(n) || !Number.isInteger(v) || v < 0 || v > max) fail(400, `${label} must be from 0 to ${max / 100}%`);
  return v;
}
// Roofr L2 (migration 512): field_templates.option_defaults = { options: { <key>: ... } } in the SAME shape as a proposal's
// option_edits.options, so a proposal made from the template starts with a copy of it. Keys good / better / best carry
// { upgrades, min_rate_bp, min_on: false, default_on: false } (off states only); keys x1, x2 ... are added options
// { copy_of, label, description, profit_type, rate_bp, mode: 'line', lines: {}, upgrades, min_rate_bp, min_on, default_on }.
// NULL = nothing set, which prices and renders exactly as before. MySQL 8 hands JSON back parsed, MariaDB as a string.
export function defaultsOf(raw) {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
  const options = v && typeof v === 'object' && v.options && typeof v.options === 'object' && !Array.isArray(v.options) ? v.options : {};
  const out = { options: Object.fromEntries(Object.entries(options).filter(([, o]) => o && typeof o === 'object' && !Array.isArray(o))) };
  const settings = v && typeof v === 'object' && v.settings && typeof v.settings === 'object' && !Array.isArray(v.settings) ? v.settings : null;
  if (settings) { // RX-w3-33: estimate settings, kept only when they differ from the default
    const keep = Object.fromEntries(Object.keys(TEMPLATE_SETTINGS).filter(k => typeof settings[k] === 'boolean' && settings[k] !== TEMPLATE_SETTINGS[k]).map(k => [k, settings[k]]));
    if (Object.keys(keep).length) out.settings = keep;
  }
  return out;
}
export const EXTRA_KEY = /^x\d+$/;
// RX-w3-33: the template's estimate settings and their defaults (what a template with nothing stored means). Quantities and unit
// prices are the template's own columns (show_qty, show_unit_price); these four ride in option_defaults.settings.
export const TEMPLATE_SETTINGS = { show_line_subtotals: true, show_section_subtotals: true, multi_select: false, round_qty: true };
export const settingsOf = (defaults) => ({ ...TEMPLATE_SETTINGS, ...((defaults && defaults.settings) || {}) });
// RX-w3-33: the template defaults a proposal's option edits carry when the proposal is saved as a template. Same shape as
// the defaults above (see the note at the template option save): a base option keeps only its upgrades, minimum rate and
// the two switches; an added option keeps the option it copies plus its own label, description, profit and upgrades; the
// estimate settings ride along. A proposal edit with nothing template-shaped in it (plain lines, notes) carries nothing —
// the template's lines come from the proposal's lines, not its edits. An added option whose edit lost its copy_of cannot
// be held by a template and is skipped. Pure: no database, no scope.
export function defaultsFromEdits(edits) {
  const src = edits && typeof edits === 'object' && !Array.isArray(edits) ? edits : {};
  const srcOptions = src.options && typeof src.options === 'object' && !Array.isArray(src.options) ? src.options : {};
  const options = {};
  for (const [key, e] of Object.entries(srcOptions)) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const carried = {};
    if (Array.isArray(e.upgrades) && e.upgrades.length) carried.upgrades = e.upgrades;
    if (e.min_rate_bp != null) carried.min_rate_bp = e.min_rate_bp;
    if (e.min_on === false) carried.min_on = false;
    if (e.default_on === false) carried.default_on = false;
    if (EXTRA_KEY.test(key)) {
      if (!e.copy_of) continue;
      options[key] = { copy_of: e.copy_of, label: typeof e.label === 'string' ? e.label : '', description: typeof e.description === 'string' ? e.description : '', profit_type: e.profit_type || 'margin', rate_bp: e.rate_bp ?? null, mode: 'line', lines: {}, ...carried };
    } else if (OPTIONS.includes(key) && Object.keys(carried).length) options[key] = carried;
  }
  const out = { options };
  const settings = {};
  const srcSettings = src.settings && typeof src.settings === 'object' && !Array.isArray(src.settings) ? src.settings : {};
  for (const k of Object.keys(TEMPLATE_SETTINGS)) if (typeof srcSettings[k] === 'boolean') settings[k] = srcSettings[k];
  if (Object.keys(settings).length) out.settings = settings;
  return out;
}
function shapeTemplate(r) {
  if (!r) return null;
  return {
    ...r, option_defaults: defaultsOf(r.option_defaults), id: Number(r.id), cover_photo_id: r.cover_photo_id == null ? null : Number(r.cover_photo_id), show_qty: Number(r.show_qty),
    show_unit_price: Number(r.show_unit_price), min_margin_bp: r.min_margin_bp == null ? null : Number(r.min_margin_bp), active: Number(r.active), revision: Number(r.revision),
  };
}
function templateFields(input, base = null) {
  const has = k => input[k] !== undefined;
  const text = (k, label) => (has(k) ? str(input[k], { max: TEXT_MAX, label }) : (base ? base[k] ?? '' : ''));
  const f = {
    name: has('name') ? str(input.name, { max: 120, min: 1, label: 'Template name' }) : base?.name,
    roof_kind: has('roof_kind') ? pickIn(input.roof_kind, ROOF_KINDS, 'Roof kind') : (base?.roof_kind ?? 'shingle'),
    intro: text('intro', 'Intro'),
    terms: text('terms', 'Terms'),
    warranty: text('warranty', 'Warranty'),
    cover_photo_id: has('cover_photo_id') ? (String(input.cover_photo_id ?? '').trim() === '' ? null : idOf(input.cover_photo_id, 'Cover photo')) : (base?.cover_photo_id ?? null),
    show_qty: has('show_qty') ? boolOf(input.show_qty) : (base?.show_qty ?? 0),
    show_unit_price: has('show_unit_price') ? boolOf(input.show_unit_price) : (base?.show_unit_price ?? 0),
    min_margin_bp: has('min_margin_bp') || has('min_margin_pct') ? bpOf(input, 'min_margin', MAX_MARGIN_BP, 'Minimum margin') : (base?.min_margin_bp ?? null),
    ...coverInput(input, base || {}),
    sections: has('sections') ? JSON.stringify(resolveSections(input.sections)) : (base?.sections == null ? null : JSON.stringify(resolveSections(base.sections))), // MySQL 8 hands JSON back parsed: always bind a string
  };
  if (!f.name) fail(400, 'Template name is required');
  return f;
}
export async function lockProposalTemplate(db, scope, id, { live = true } = {}) {
  const row = shapeTemplate(await db.get('SELECT * FROM field_templates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Template'), scope.workspaceId, scope.projectId]));
  if (!row) fail(404, 'Template not found');
  if (live && !row.active) fail(409, 'This template is archived. Restore it first.');
  return row;
}
export function checkRevision(row, input) {
  if (row.revision !== Number(input.revision)) fail(409, 'This template changed. Refresh before saving.');
}

export async function upsertProposalTemplate(scope, input = {}) {
  const id = input.template_id !== undefined ? input.template_id : input.id;
  if (id === undefined || id === null || id === '') {
    const f = templateFields(input);
    return tx(async db => {
      const r = await db.run(`INSERT INTO field_templates (workspace_id, project_id, ${TPL_COLS.join(', ')}) VALUES (?,?,${TPL_COLS.map(() => '?').join(',')})`,
        [scope.workspaceId, scope.projectId, ...TPL_COLS.map(k => f[k])]);
      for (const o of OPTIONS) {
        await db.run(`INSERT INTO field_template_options (template_id, ${OPT}, label, pricing, rate_bp, description) VALUES (?,?,?,?,NULL,'')`, [r.insertId, o, OPTION_LABELS[o], 'margin']);
      }
      await activity(db, scope, 'field.template.created', r.insertId, f.name);
      return { id: r.insertId, revision: 1 };
    });
  }
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, id);
    checkRevision(row, input);
    const f = templateFields(input, row);
    await db.run(`UPDATE field_templates SET ${TPL_COLS.map(k => `${k}=?`).join(', ')}, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`, [...TPL_COLS.map(k => f[k]), row.id, scope.workspaceId, scope.projectId]);
    // RX-w3-33: estimate settings from the details form (setting__<name>); a form that sends none leaves them as they are
    if (Object.keys(TEMPLATE_SETTINGS).some(k => input['setting__' + k] !== undefined)) {
      const defaults = defaultsOf(row.option_defaults);
      const next = { ...settingsOf(defaults) };
      for (const k of Object.keys(TEMPLATE_SETTINGS)) if (input['setting__' + k] !== undefined) next[k] = !!boolOf(input['setting__' + k]);
      const nextDefaults = defaultsOf({ ...defaults, settings: next });
      if (!sameJson(nextDefaults, defaults)) await db.run('UPDATE field_templates SET option_defaults=? WHERE id=? AND workspace_id=? AND project_id=?', [nextDefaults.settings || Object.keys(nextDefaults.options).length ? JSON.stringify(nextDefaults) : null, row.id, scope.workspaceId, scope.projectId]);
    }
    await activity(db, scope, 'field.template.updated', row.id, f.name);
    return { id: row.id, revision: row.revision + 1 };
  });
}

// Lines from the editor (repeated item_option/item_catalog/item_qty/item_sort fields), an array, or a JSON string.
// A row with no catalog item is a blank editor row and is dropped.
function templateItemsOf(input) {
  let rows;
  const pick = k => (input[k] !== undefined ? input[k] : input[`${k}[]`]); // item_catalog or item_catalog[]
  if (pick('item_catalog') !== undefined) {
    const cat = [].concat(pick('item_catalog'));
    const opt = [].concat(pick('item_option') ?? []);
    const qty = [].concat(pick('item_qty') ?? []);
    const sort = [].concat(pick('item_sort') ?? []);
    const section = [].concat(pick('item_section') ?? []);
    rows = cat.map((c, i) => ({ option: opt[i], catalog_id: c, qty_override: qty[i], sort: sort[i], section: section[i] }));
  } else if (Array.isArray(input.items)) rows = input.items;
  else if (typeof input.items === 'string' && input.items.trim()) {
    try { rows = JSON.parse(input.items); } catch { fail(400, 'items must be a JSON list'); }
    if (!Array.isArray(rows)) fail(400, 'items must be a JSON list');
  } else rows = [];
  const out = [];
  rows.forEach((r, i) => {
    if (!r || r.catalog_id == null || String(r.catalog_id).trim() === '') return;
    const at = `Line ${i + 1}`; // the editor's row number, so a mismatch names the row instead of shifting values
    if (r.option == null || String(r.option).trim() === '') fail(400, `${at}: choose an option (${OPTIONS.join(', ')}) for the catalog item`);
    const option = pickIn(r.option, OPTIONS, `${at}: Option`);
    const catalog_id = idOf(r.catalog_id, `${at}: Catalog item`);
    let qty = null;
    if (r.qty_override != null && String(r.qty_override).trim() !== '') {
      qty = Math.round(Number(r.qty_override) * 1000) / 1000;
      if (!Number.isFinite(qty) || qty <= 0 || qty > 1000000) fail(400, `${at}: Quantity override must be a number more than 0`);
    }
    const sort = r.sort == null || String(r.sort).trim() === '' ? i + 1 : Number(r.sort);
    if (!Number.isInteger(sort) || sort < 0 || sort > 100000) fail(400, `${at}: Sort must be a whole number`);
    const section = String(r.section ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (section.length > SECTION_MAX) fail(400, `${at}: Section name is at most ${SECTION_MAX} characters`);
    out.push({ option, catalog_id, qty_override: qty, sort, section });
  });
  if (out.length > 300) fail(400, 'A template holds at most 300 lines');
  return out;
}

export async function setTemplateItems(scope, input = {}) {
  const items = templateItemsOf(input);
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, input.template_id ?? input.id);
    checkRevision(row, input);
    const ids = [...new Set(items.map(i => i.catalog_id))];
    if (ids.length) {
      const found = new Set((await db.all('SELECT id FROM field_catalog WHERE workspace_id=? AND project_id=? AND id IN (?)', [scope.workspaceId, scope.projectId, ids])).map(r => Number(r.id)));
      const missing = ids.filter(i => !found.has(i));
      if (missing.length) fail(404, `Catalog item not found: ${missing.join(', ')}`);
    }
    await db.run('DELETE FROM field_template_items WHERE template_id=?', [row.id]);
    for (const it of items) {
      await db.run(`INSERT INTO field_template_items (template_id, ${OPT}, catalog_id, qty_override, sort, section) VALUES (?,?,?,?,?,?)`, [row.id, it.option, it.catalog_id, it.qty_override, it.sort, it.section || '']);
    }
    await db.run('UPDATE field_templates SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'field.template.items', row.id, `${row.name}: ${items.length} lines`);
    return { id: row.id, items: items.length, revision: row.revision + 1 };
  });
}

// RX-w3-32: the per-option profit switches. Only what the form sent changes; the off states are all that is stored, so an
// untouched option reads and prices exactly as before. min_rate is typed in the option's own profit type.
function profitFlagsFrom(input, pricing, cur = {}) {
  const e = { ...cur };
  if (input.default_on !== undefined) { if (boolOf(input.default_on)) delete e.default_on; else e.default_on = false; }
  if (input.min_on !== undefined) { if (boolOf(input.min_on)) delete e.min_on; else e.min_on = false; }
  if (input.min_rate_pct !== undefined || input.min_rate_bp !== undefined) {
    const bp = bpOf(input, 'min_rate', pricing === 'markup' ? MAX_MARKUP_BP : MAX_MARGIN_BP, 'Minimum');
    if (bp == null) delete e.min_rate_bp; else e.min_rate_bp = bp;
  }
  return e;
}
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export async function saveOptionDefaults(db, scope, row, defaults, said) {
  const clean = defaultsOf(defaults);
  const json = Object.keys(clean.options).length || clean.settings ? JSON.stringify(clean) : null;
  await db.run('UPDATE field_templates SET option_defaults=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [json, row.id, scope.workspaceId, scope.projectId]);
  await activity(db, scope, 'field.template.options', row.id, `${row.name}: ${said}`);
  return { id: row.id, revision: row.revision + 1 };
}
// RX-w3-29: an added option (x1, x2 ...) is saved by the same form as Good / Better / Best: label, profit type, default and
// minimum rate with their switches, description. Which lines it copies is set when it is added and never changes here.
async function setExtraOption(scope, input) {
  const option = String(input.option).trim();
  const pricing = pickIn(input.pricing ?? 'margin', PRICING, 'Pricing');
  const rate = pricing === 'margin' ? bpOf(input, 'rate', MAX_MARGIN_BP, 'Margin') : bpOf(input, 'rate', MAX_MARKUP_BP, 'Markup');
  const label = str(input.label, { max: 60, min: 1, label: 'Option label' });
  const description = str(input.description, { max: 5000, label: 'Description' });
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, input.template_id ?? input.id);
    checkRevision(row, input);
    const defaults = defaultsOf(row.option_defaults);
    const cur = defaults.options[option];
    if (!cur || !cur.copy_of) fail(404, 'Option not found');
    defaults.options[option] = profitFlagsFrom(input, pricing, { ...cur, label, description, profit_type: pricing, rate_bp: rate });
    return { ...(await saveOptionDefaults(db, scope, row, defaults, `${label} saved`)), option };
  });
}
export async function setTemplateOption(scope, input = {}) {
  if (EXTRA_KEY.test(String(input.option ?? '').trim())) return setExtraOption(scope, input);
  const option = pickIn(input.option, OPTIONS, 'Option');
  const pricing = pickIn(input.pricing ?? 'margin', PRICING, 'Pricing');
  const rate = pricing === 'margin' ? bpOf(input, 'rate', MAX_MARGIN_BP, 'Margin') : bpOf(input, 'rate', MAX_MARKUP_BP, 'Markup');
  const label = str(input.label == null || String(input.label).trim() === '' ? OPTION_LABELS[option] : input.label, { max: 60, min: 1, label: 'Option label' });
  const description = str(input.description, { max: 5000, label: 'Description' });
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, input.template_id ?? input.id);
    checkRevision(row, input);
    const defaults = defaultsOf(row.option_defaults);
    const flags = profitFlagsFrom(input, pricing, defaults.options[option]);
    await db.run(`INSERT INTO field_template_options (template_id, ${OPT}, label, pricing, rate_bp, description) VALUES (?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE label=VALUES(label), pricing=VALUES(pricing), rate_bp=VALUES(rate_bp), description=VALUES(description)`, [row.id, option, label, pricing, rate, description]);
    if (sameJson(flags, defaults.options[option] || {})) await db.run('UPDATE field_templates SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    else { // only a change to the switches or the minimum touches the new column
      if (Object.keys(flags).length) defaults.options[option] = flags; else delete defaults.options[option];
      await db.run('UPDATE field_templates SET option_defaults=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [Object.keys(defaults.options).length || defaults.settings ? JSON.stringify(defaults) : null, row.id, scope.workspaceId, scope.projectId]);
    }
    await activity(db, scope, 'field.template.option', row.id, `${row.name}: ${label}`);
    return { id: row.id, option, revision: row.revision + 1 };
  });
}

export async function archiveProposalTemplate(scope, input = {}) {
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, input.template_id ?? input.id, { live: false });
    const active = input.restore ? 1 : 0;
    if (row.active !== active) {
      await db.run('UPDATE field_templates SET active=?, revision=revision+1 WHERE id=?', [active, row.id]);
      await activity(db, scope, active ? 'field.template.restored' : 'field.template.archived', row.id, row.name);
    }
    return { id: row.id, active };
  });
}

export async function readProposalTemplate(scope, id) {
  const row = shapeTemplate(await one('SELECT * FROM field_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Template'), scope.workspaceId, scope.projectId]));
  if (!row) fail(404, 'Template not found');
  const opts = await q(`SELECT ${OPT} AS opt, label, pricing, rate_bp, description FROM field_template_options WHERE template_id=?`, [row.id]);
  row.options = Object.fromEntries(OPTIONS.map(o => {
    const r = opts.find(x => x.opt === o);
    return [o, r
      ? { option: o, label: r.label, pricing: r.pricing, rate_bp: r.rate_bp == null ? null : Number(r.rate_bp), description: r.description || '' }
      : { option: o, label: OPTION_LABELS[o], pricing: 'margin', rate_bp: null, description: '' }];
  }));
  // RX-w3-32 / RX-w3-30 (migration 512): each option's Default and Minimum switches, its own minimum and its upgrades.
  for (const o of OPTIONS) {
    const d = row.option_defaults.options[o] || {};
    Object.assign(row.options[o], { default_on: d.default_on !== false, min_on: d.min_on !== false, min_rate_bp: d.min_rate_bp == null ? null : Number(d.min_rate_bp), upgrades: Array.isArray(d.upgrades) ? d.upgrades : [] });
  }
  row.settings = settingsOf(row.option_defaults); // RX-w3-33
  // RX-w3-29: the added options, in the order they were added.
  row.extras = Object.entries(row.option_defaults.options).filter(([k, d]) => EXTRA_KEY.test(k) && d.copy_of).sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1))).map(([k, d]) => ({
    key: k, copy_of: String(d.copy_of), label: String(d.label || `Option ${k}`), description: String(d.description || ''), pricing: d.profit_type === 'markup' ? 'markup' : 'margin',
    rate_bp: d.rate_bp == null ? null : Number(d.rate_bp), default_on: d.default_on !== false, min_on: d.min_on !== false, min_rate_bp: d.min_rate_bp == null ? null : Number(d.min_rate_bp), upgrades: Array.isArray(d.upgrades) ? d.upgrades : [],
  }));
  row.items = (await q(`SELECT i.id, i.${OPT} AS opt, i.catalog_id, i.qty_override, i.sort, i.section, c.name, c.type, c.unit, c.measure_key, c.cost_cents, c.active, c.pitch_band
      FROM field_template_items i JOIN field_catalog c ON c.id=i.catalog_id AND c.workspace_id=? AND c.project_id=?
      WHERE i.template_id=? ORDER BY FIELD(i.${OPT}, 'good', 'better', 'best'), i.sort, i.id`, [scope.workspaceId, scope.projectId, row.id]))
    .map(r => ({
      id: Number(r.id), option: r.opt, catalog_id: Number(r.catalog_id), qty_override: r.qty_override == null ? null : Number(r.qty_override), sort: Number(r.sort), section: r.section || '',
      name: r.name, type: r.type, unit: r.unit, measure_key: r.measure_key, cost_cents: r.cost_cents == null ? null : Number(r.cost_cents), active: Number(r.active), pitch_band: r.pitch_band,
    }));
  return row;
}

export async function listProposalTemplates(scope, { active = true } = {}) {
  const rows = await q(`SELECT t.*,
      (SELECT COUNT(*) FROM field_template_items i WHERE i.template_id=t.id) AS item_count,
      (SELECT COUNT(*) FROM field_template_items i JOIN field_catalog c ON c.id=i.catalog_id WHERE i.template_id=t.id AND c.cost_cents IS NULL) AS no_cost_count
    FROM field_templates t WHERE t.workspace_id=? AND t.project_id=? AND t.active=? ORDER BY t.name, t.id LIMIT 200`, [scope.workspaceId, scope.projectId, active ? 1 : 0]);
  return rows.map(r => ({ ...shapeTemplate(r), item_count: Number(r.item_count), no_cost_count: Number(r.no_cost_count) }));
}

export const itemsByIdFor = (scope, template) => catalogById(scope, (template.items || []).map(i => i.catalog_id));

// ---------- RF-04 (Roofr re-audit 2026-10-30): option profit type, per-line margins linked to the option ----------
// An option prices by `profit_type` (margin: price = cost / (1 - rate); markup: price = cost x (1 + rate)) at `rate_bp`.
// Every line carries its own rate. A line is "linked" by default: it takes the option rate, so changing the option rate
// moves every linked line. An unlinked line keeps the rate it had (unlinkLine freezes the current effective rate) until it
// is relinked. Prices are per line (no proportional share), so the option subtotal is the sum of the line prices and the
// gross profit is subtotal - COGS. Pure: no DB. line_edits is { [lineKey]: { rate_bp, linked, show, section } }.
export const PROFIT_TYPES = ['margin', 'markup'];
export const marginToMarkupBp = (m) => Math.round(Number(m) * 10000 / (10000 - Number(m)));
export const markupToMarginBp = (k) => Math.round(Number(k) * 10000 / (10000 + Number(k)));
// Gross profit, margin and markup read back from a cost and a price. null cost = no profit figures (per-square options).
export function profitOf(costCents, priceCents) {
  if (costCents == null || priceCents == null) return { gross_profit_cents: null, margin_bp: null, markup_bp: null };
  const c = Number(costCents); const p = Number(priceCents);
  return { gross_profit_cents: p - c, margin_bp: p > 0 ? Math.round((p - c) * 10000 / p) : 0, markup_bp: c > 0 ? Math.round((p - c) * 10000 / c) : 0 };
}
// RX-w3-32: with the option's "Default %" switched off (defaultOn false) no line follows the option rate; a line prices only at its own typed rate.
export const lineRateOf = (edit, optionRateBp, defaultOn = true) => {
  if (defaultOn === false) return edit && edit.rate_bp != null ? Number(edit.rate_bp) : null;
  return edit && edit.linked === false && edit.rate_bp != null ? Number(edit.rate_bp) : optionRateBp == null ? null : Number(optionRateBp);
};
export function priceLinesByMargin(lines, { profit_type = 'margin', rate_bp = null, line_edits = {}, default_on = true } = {}) {
  if (!PROFIT_TYPES.includes(profit_type)) fail(400, 'Profit type must be margin or markup');
  if (rate_bp != null) priceOf(0, profit_type, Number(rate_bp)); // validates the rate (whole bp, margin under 100 %)
  const edits = line_edits || {};
  const out = (lines || []).map(l => {
    const key = String(l.key ?? l.catalog_id);
    const e = edits[key] || null;
    const rate = lineRateOf(e, rate_bp, default_on);
    const linked = !(e && e.linked === false);
    const cost = l.cost_cents == null ? null : Number(l.cost_cents);
    const price = cost == null || rate == null ? null : priceOf(cost, profit_type, rate);
    const qty = Number(l.qty);
    return { ...l, rate_bp: rate, linked, price_cents: price, unit_price_cents: price == null ? null : qty > 0 ? Math.round(price / qty) : price, ...profitOf(cost, price) };
  });
  const ready = (rate_bp != null || default_on === false) && out.length > 0 && out.every(l => l.price_cents != null);
  const C = ready ? out.reduce((a, l) => a + l.cost_cents, 0) : null;
  const P = ready ? out.reduce((a, l) => a + l.price_cents, 0) : null;
  const prof = profitOf(C, P);
  return { lines: out, ready, cost_cents: C, price_cents: P, gross_profit_cents: prof.gross_profit_cents, effective_margin_bp: prof.margin_bp, effective_markup_bp: prof.markup_bp };
}
// Unlinking freezes the line at the rate it shows right now (the option rate), so nothing changes until the user types.
export function unlinkLine(edits, key, optionRateBp) {
  const k = String(key); const cur = (edits || {})[k] || {};
  return { ...(edits || {}), [k]: { ...cur, rate_bp: cur.linked === false && cur.rate_bp != null ? Number(cur.rate_bp) : (optionRateBp == null ? null : Number(optionRateBp)), linked: false } };
}
export function relinkLine(edits, key) {
  const k = String(key); const cur = (edits || {})[k] || {};
  return { ...(edits || {}), [k]: { ...cur, linked: true } };
}

// ---------- Roofr lane H: duplicate, rename, section layout (RX-w3-20, RX-w3-22, RX-w3-23, RX-w3-28) ----------
export async function renameProposalTemplate(scope, input = {}) {
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, input.template_id ?? input.id, { live: false });
    if (input.revision != null && input.revision !== '') checkRevision(row, input);
    await db.run('UPDATE field_templates SET name=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [name, row.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'field.template.renamed', row.id, name);
    return { id: row.id, name, revision: row.revision + 1 };
  });
}
// A copy keeps the three options, every item, the texts, the cover and the sections; it starts active under a new name.
export async function duplicateProposalTemplate(scope, input = {}) {
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, input.template_id ?? input.id, { live: false });
    const name = str(input.name || `${row.name} (copy)`, { max: 120, min: 1, label: 'Template name' });
    const keep = [...TPL_COLS.filter(k => k !== 'name'), 'file_document_ids'];
    const made = await db.run(`INSERT INTO field_templates (workspace_id, project_id, name, ${keep.join(', ')}) SELECT workspace_id, project_id, ?, ${keep.join(', ')} FROM field_templates WHERE id=?`, [name, row.id]);
    await db.run(`INSERT INTO field_template_options (template_id, ${OPT}, label, pricing, rate_bp, description) SELECT ?, ${OPT}, label, pricing, rate_bp, description FROM field_template_options WHERE template_id=?`, [made.insertId, row.id]);
    await db.run(`INSERT INTO field_template_items (template_id, ${OPT}, catalog_id, qty_override, sort, section) SELECT ?, ${OPT}, catalog_id, qty_override, sort, section FROM field_template_items WHERE template_id=?`, [made.insertId, row.id]);
    if (Object.keys(row.option_defaults.options).length || row.option_defaults.settings) await db.run('UPDATE field_templates SET option_defaults=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(row.option_defaults), made.insertId, scope.workspaceId, scope.projectId]); // migration 512: added options, upgrades and profit switches come with the copy
    await activity(db, scope, 'field.template.duplicated', made.insertId, name);
    return { id: Number(made.insertId), name, copied_from: row.id, revision: 1 };
  });
}
// op: add | remove | move | show | hide | rename (src/field/proposal-sections.js applyOp), or cover (layout + title).
export async function saveTemplateLayout(scope, input = {}) {
  return tx(async db => {
    const row = await lockProposalTemplate(db, scope, input.template_id ?? input.id);
    checkRevision(row, input);
    const cover = coverInput(input, row);
    const list = input.op === 'cover' ? resolveSections(row.sections) : applyOp(resolveSections(row.sections), input);
    await db.run('UPDATE field_templates SET sections=?, cover_layout=?, cover_title=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(list), cover.cover_layout, cover.cover_title, row.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'field.template.layout', row.id, row.name);
    return { id: row.id, revision: row.revision + 1, sections: list.length };
  });
}

// ---------- Roofr L2 (RX-w3-29 / 30 / 32): what a proposal inherits from its template ----------
// The proposal's option_edits start as a copy of the template's option_defaults: upgrades and the Minimum switch / rate on
// Good / Better / Best, added options with their own rate and upgrades. A base option whose Default % is switched off is
// priced per line (mode 'line', no default rate), the same state the proposal editor writes for that switch. Pure: no DB.
// null when the template sets none of this, so a template without it makes a proposal exactly as before.
export function seedEditsFromTemplate(template) {
  const d = defaultsOf(template?.option_defaults);
  const out = {};
  for (const [k, o] of Object.entries(d.options)) {
    if (OPTIONS.includes(k)) {
      const e = {};
      if (Array.isArray(o.upgrades) && o.upgrades.length) e.upgrades = JSON.parse(JSON.stringify(o.upgrades));
      if (o.min_rate_bp != null) e.min_rate_bp = Number(o.min_rate_bp);
      if (o.min_on === false) e.min_on = false;
      if (o.default_on === false) { e.default_on = false; e.mode = 'line'; e.profit_type = template.options?.[k]?.pricing === 'markup' ? 'markup' : 'margin'; }
      if (Object.keys(e).length) out[k] = e;
    } else if (EXTRA_KEY.test(k) && OPTIONS.includes(o.copy_of)) out[k] = JSON.parse(JSON.stringify(o));
  }
  const settings = {}; // the two proposal-page toggles live in option_edits.settings; multi_select and round_qty are read by createProposal
  for (const k of ['show_line_subtotals', 'show_section_subtotals']) if (d.settings && d.settings[k] === false) settings[k] = false;
  return Object.keys(out).length || Object.keys(settings).length ? { options: out, ...(Object.keys(settings).length ? { settings } : {}) } : null;
}
