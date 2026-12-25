// src/pm/net-sheet.js — the estimated seller net sheet for one buyer offer (realty lane 248). Pure: no database, no clock.
// Everything is integer cents; percentages are basis points (600 = 6.00%). NO RATE HAS A DEFAULT: the commission, the closing
// costs, the payoff and any other cost are typed by the agent per listing (rf_offer_sheets) and a deduction the agent has
// not entered stays null: the line reads "Not entered" and the net is flagged incomplete instead of guessing a number.
// The one statutory figure is Kentucky's real estate transfer tax, an option the agent picks, cited from the primary source
// fetched 2026-10-17: KRS 142.050(2) "A tax upon the grantor named in the deed shall be imposed at the rate of fifty cents
// ($0.50) for each $500 of value or fraction thereof"; (1)(b)1 defines value as the full actual consideration, including
// the amount of any lien. The exemptions in KRS 142.050(7) are not evaluated here.

export const TRANSFER_MODES = ['none', 'krs_142_050', 'rate'];
export const TRANSFER_LABELS = {
  none: 'Not entered',
  krs_142_050: 'Kentucky transfer tax, KRS 142.050(2): $0.50 per $500 of value or fraction, on the seller',
  rate: 'A rate I type (percent of the price)',
};
export const KRS_142_050 = Object.freeze({
  cite: 'KRS 142.050(2)',
  url: 'https://apps.legislature.ky.gov/law/statutes/statute.aspx?id=43160',
  fetched: '2026-10-17',
  step_cents: 50000, // each $500 of value or fraction thereof
  tax_per_step_cents: 50, // fifty cents
});

// Half-up percentage of an amount: floor((cents * bps + 5000) / 10000). Both are integers well inside 2^53 here.
export function bpsOf(cents, bps) {
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(bps) || cents < 0 || bps < 0) throw new RangeError('bpsOf needs non-negative integers');
  return Math.floor((cents * bps + 5000) / 10000);
}
// KRS 142.050(2): $0.50 for each $500 of value or a fraction of $500 (so $500.01 is two steps).
export function krsTransferTaxCents(valueCents) {
  if (!Number.isSafeInteger(valueCents) || valueCents < 0) throw new RangeError('valueCents must be a non-negative integer');
  return Math.ceil(valueCents / KRS_142_050.step_cents) * KRS_142_050.tax_per_step_cents;
}
export const percentText = (bps) => (bps == null ? '' : `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`);

const nn = (v) => (v == null ? null : Number(v));

// offer: { price_cents, concessions_cents, warranty_cents }; sheet: the listing's stored inputs or null.
// Returns { lines: [{ key, label, cents, basis, entered }], deductions_cents, net_cents, complete, missing: [label] }.
// `cents` on a deduction line is a positive number to subtract, or null = not entered. The price line is first.
export function netSheet(offer, sheet) {
  const price = Number(offer.price_cents) || 0;
  const s = sheet || {};
  const mode = TRANSFER_MODES.includes(s.transfer_tax_mode) ? s.transfer_tax_mode : 'none';
  const lines = [];
  const add = (key, label, cents, basis) => lines.push({ key, label, cents, basis, entered: cents != null });

  add('commission', 'Commission', nn(s.commission_bps) == null ? null : bpsOf(price, nn(s.commission_bps)),
    nn(s.commission_bps) == null ? 'Enter the total commission % for this listing' : `${percentText(nn(s.commission_bps))} of the price`);
  if (mode === 'krs_142_050') add('transfer_tax', 'Kentucky transfer tax', krsTransferTaxCents(price), `${KRS_142_050.cite}: $0.50 per $500 or fraction, on the seller; exemptions not checked`);
  else if (mode === 'rate' && nn(s.transfer_tax_bps) != null) add('transfer_tax', 'Transfer tax', bpsOf(price, nn(s.transfer_tax_bps)), `${percentText(nn(s.transfer_tax_bps))} of the price (rate typed by the agent)`);
  else add('transfer_tax', 'Transfer tax', null, 'Pick the Kentucky statute or type a rate for this listing');
  add('closing_costs', "Seller's closing costs", nn(s.closing_costs_cents), nn(s.closing_costs_cents) == null ? 'Enter the seller closing costs for this listing' : 'Entered by the agent for this listing');
  add('payoff', 'Mortgage and lien payoff', nn(s.payoff_cents), nn(s.payoff_cents) == null ? 'Enter the payoff for this listing' : 'Entered by the agent for this listing');
  if (nn(s.other_cents) != null) add('other', String(s.other_label || '').trim() || 'Other cost', nn(s.other_cents), 'Entered by the agent for this listing');
  add('concessions', 'Seller concessions in this offer', Number(offer.concessions_cents) || 0, 'From the offer');
  add('warranty', 'Home warranty paid by the seller', Number(offer.warranty_cents) || 0, 'From the offer');

  const deductions = lines.reduce((a, l) => a + (l.cents == null ? 0 : l.cents), 0);
  const missing = lines.filter((l) => l.cents == null).map((l) => l.label);
  return { price_cents: price, lines, deductions_cents: deductions, net_cents: price - deductions, complete: missing.length === 0, missing };
}

export function usd(cents) {
  if (cents == null) return '';
  const n = Number(cents);
  return `${n < 0 ? '-' : ''}$${(Math.abs(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
const FIN = { cash: 'Cash', conventional: 'Conventional', fha: 'FHA', va: 'VA', usda: 'USDA', other: 'Other' };
// The side-by-side grid of a comparison: one column per offer, terms first, then the estimated net sheet. With money=false
// (a viewer without money.view) no amount row and no net sheet is built at all, so no $ can leak from this grid.
// offers: listOffers() rows (each with .net when money). Returns { terms: [{label, cells}], net: [...] | null }.
export function comparisonMatrix(offers, { money = true } = {}) {
  const row = (label, fn, kind = 'text') => ({ label, kind, cells: offers.map(fn) });
  const terms = [
    row('Status', (o) => o.status_label), row('Buyer', (o) => o.buyer_name), row("Buyer's agent", (o) => o.agent_name || ''),
    ...(money ? [row('Offer price', (o) => usd(o.price_cents), 'money'), row('Earnest money', (o) => usd(o.earnest_cents), 'money')] : []),
    row('Financing', (o) => FIN[o.financing] || o.financing),
    ...(money ? [row('Down payment', (o) => (o.financing === 'cash' ? 'Cash' : usd(o.down_payment_cents)), 'money'), row('Seller concessions', (o) => usd(o.concessions_cents), 'money'),
      row('Home warranty (seller pays)', (o) => usd(o.warranty_cents), 'money'), row('Appraisal gap coverage', (o) => usd(o.appraisal_gap_cents), 'money')] : []),
    row('Inspection days', (o) => (o.inspection_days == null ? '' : String(o.inspection_days))), row('Closing date', (o) => o.closing_on || ''),
    row('Possession', (o) => o.possession || ''), row('Contingencies', (o) => o.contingencies || ''), row('Notes', (o) => o.notes || ''),
  ];
  if (!money) return { terms, net: null };
  const keys = [];
  for (const o of offers) for (const l of o.net.lines) if (!keys.some((k) => k.key === l.key)) keys.push({ key: l.key, label: l.label });
  const net = [
    row('Offer price', (o) => usd(o.net.price_cents), 'money'),
    ...keys.map((k) => row(`Less: ${k.label}`, (o) => { const l = o.net.lines.find((x) => x.key === k.key); return !l ? '' : l.cents == null ? 'Not entered' : `-${usd(l.cents)}`; }, 'money')),
    { ...row('Estimated net to seller', (o) => usd(o.net.net_cents), 'money'), total: true },
    row('Estimate status', (o) => (o.net.complete ? 'All deductions entered' : `Leaves out: ${o.net.missing.join(', ')}`)),
  ];
  return { terms, net };
}

// The best row of a comparison: highest estimated net, only among offers that are still live. Ties keep the earlier row.
export function bestNetId(rows) {
  let best = null;
  for (const r of rows) {
    if (!['received', 'countered', 'accepted'].includes(r.status)) continue;
    if (best == null || r.net.net_cents > best.net.net_cents) best = r;
  }
  return best ? best.id : null;
}
