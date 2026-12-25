// src/field/change-order-calc.js — the change-order builder's pure money rules (Roofr RX-w3-19). No database, no imports.
// A change order keeps ONE flat list of lines (the same JSON column it always had) and an optional list of sections that the
// lines point at by id. A change order with no sections is the one it always was: a single implicit section, no tax, and the
// line totals frozen when it was drafted. Money is integer cents everywhere. A line total is qty x unit price rounded half
// away from zero (the repo's half-up rule on non-negative cents, mirrored for a credit so a removed line equals the added
// one with the sign flipped). Sales tax is one amount: the taxable lines of every section added up, times the rate in basis
// points, rounded the same way. Nothing here trusts a total from the browser: callers pass quantities and unit prices only.

export const MAX_SECTIONS = 12;
export const MAX_LINES = 100;
export const MAX_SECTION_NAME = 60;
export const MAX_TAX_BP = 2500; // the proposal's own ceiling (src/field/proposals.js MAX_TAX_BP): 25 %
export const MAX_DELTA_CENTS = 2000000000; // delta_cents is a 32-bit INT
export const SECTION_PRESETS = ['Added work', 'Removed work'];
export const DEFAULT_SECTION_NAME = 'Changes'; // the name an old change order's lines get when its first section is added

// n / d rounded half away from zero, on BigInt so a big quantity times a big price cannot lose a cent to a float.
function divRound(n, d) {
  const neg = n < 0n; const a = neg ? -n : n;
  const r = (a + d / 2n) / d;
  return Number(neg ? -r : r);
}
// qty (up to 3 decimals) x unit price in cents.
export function lineTotalCents(qty, unitPriceCents) {
  const milli = BigInt(Math.round(Number(qty) * 1000));
  return divRound(milli * BigInt(unitPriceCents), 1000n);
}
// cents x basis points / 10000.
export function taxCents(baseCents, rateBp) {
  return divRound(BigInt(baseCents) * BigInt(Math.round(Number(rateBp) || 0)), 10000n);
}

const cleanName = (v) => String(v ?? '').replace(/[\p{Cc}<>]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_SECTION_NAME);
export { cleanName as sectionName };

// [{ id, name }] from stored JSON or a request. null when there are none (the implicit section). Throws a plain Error with
// a message the caller turns into a 400: this module has no HTTP in it.
export function normalizeSections(raw) {
  if (raw == null || (Array.isArray(raw) && !raw.length)) return null;
  if (!Array.isArray(raw)) throw new Error('Sections must be a list');
  if (raw.length > MAX_SECTIONS) throw new Error(`Use up to ${MAX_SECTIONS} sections`);
  const seen = new Set(); const out = [];
  for (const s of raw) {
    const id = String(s?.id ?? '').trim();
    const name = cleanName(s?.name);
    if (!/^s\d{1,3}$/.test(id) || seen.has(id)) throw new Error('A section id is missing or repeated');
    if (!name) throw new Error('A section needs a name');
    const section = { id, name };
    if (s.tax_rate_bp != null) {
      if (!Number.isInteger(s.tax_rate_bp) || s.tax_rate_bp < 0 || s.tax_rate_bp > MAX_TAX_BP) {
        throw new Error('Section tax rate must be between 0% and 25%');
      }
      section.tax_rate_bp = s.tax_rate_bp;
    }
    seen.add(id); out.push(section);
  }
  return out;
}
export function nextSectionId(sections) {
  const n = (sections || []).reduce((m, s) => Math.max(m, Number(String(s.id).slice(1)) || 0), 0);
  return `s${n + 1}`;
}
export function nextLineId(lines) {
  const n = (lines || []).reduce((m, l) => Math.max(m, Number(String(l.id || '').slice(1)) || 0), 0);
  return `l${n + 1}`;
}
// A copy of the lines where every line has an id (an older change order's lines have none): l1, l2 ... in order, stable
// from one read to the next, so the page and the edit that follows agree on which line is which.
export function withLineIds(lines) {
  const out = (lines || []).map(l => ({ ...l }));
  out.forEach((l) => { if (!l.id) l.id = nextLineId(out); });
  return out;
}

// Totals of a change order: { grouped, sections: [{ id, name, lines, subtotal_cents, taxable_cents }], subtotal_cents,
// taxable_cents, tax_rate_bp, tax_cents, delta_cents }. A line whose section is gone sits in the first section. line_total_cents
// is read as stored (every write recomputes it from qty and unit price in buildLine below).
export function totalsOf({ sections = null, lines = [], tax_rate_bp = 0 } = {}) {
  const list = Array.isArray(sections) && sections.length ? sections : null;
  const groups = (list || [{ id: '', name: '' }]).map(s => ({ ...s, lines: [], subtotal_cents: 0, taxable_cents: 0 }));
  const byId = new Map(groups.map(g => [g.id, g]));
  for (const l of lines || []) {
    const g = byId.get(l.section) || groups[0];
    const cents = Number(l.line_total_cents) || 0;
    g.lines.push(l); g.subtotal_cents += cents; if (l.taxable) g.taxable_cents += cents;
  }
  const subtotal = groups.reduce((a, g) => a + g.subtotal_cents, 0);
  const taxable = groups.reduce((a, g) => a + g.taxable_cents, 0);
  const rate = Math.max(0, Math.min(MAX_TAX_BP, Math.round(Number(tax_rate_bp) || 0))); // an old change order has rate 0 and no taxable line: no tax
  // Round once for each distinct rate, so splitting a section cannot change its tax.
  const bases = new Map();
  for (const g of groups) {
    const sectionRate = g.tax_rate_bp ?? rate;
    bases.set(sectionRate, (bases.get(sectionRate) || 0) + g.taxable_cents);
  }
  const breakdown = [...bases].sort(([a], [b]) => a - b).map(([rate_bp, taxable_cents]) => ({
    rate_bp, taxable_cents, tax_cents: taxCents(taxable_cents, rate_bp),
  }));
  const tax = breakdown.reduce((sum, entry) => sum + entry.tax_cents, 0);
  return { grouped: !!list, sections: groups, tax_breakdown: breakdown, subtotal_cents: subtotal, taxable_cents: taxable, tax_rate_bp: rate, tax_cents: tax, delta_cents: subtotal + tax };
}

// One stored line from already-parsed values. The total is computed here; a total sent by the browser is never read.
export function buildLine({ id, section = null, description, qty, unit = 'each', unit_price_cents, taxable = false, catalog_id = null }) {
  if (!Number.isSafeInteger(unit_price_cents)) throw new Error('Unit price is required');
  const line = { id, description, qty, unit: unit || 'each', unit_price_cents, line_total_cents: lineTotalCents(qty, unit_price_cents) };
  if (section) line.section = section;
  if (taxable) line.taxable = true;
  if (catalog_id) line.catalog_id = Number(catalog_id);
  return line;
}

// The unit price a catalog picker row (src/field/item-picker.js pricedRows) puts on a change-order line, or null when the
// catalog has no price for it (the person types one; a cost is never used as a price).
export const catalogUnitPrice = (row) => (row && Number.isSafeInteger(row.unit_price_cents) ? row.unit_price_cents : null);
