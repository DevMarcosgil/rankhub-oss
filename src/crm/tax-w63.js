// W6.3 taxes, pure: no database, no network, no outside tax service (never Stripe Tax). Integer cents and basis points, BigInt math.
//
//   inclusive pricing   A price that already contains tax. The tax inside a taxable amount is gross - round(gross / (1 + rate)): the net
//                       is rounded half up, the tax is what is left, so net + tax is the gross to the cent. The customer's total never
//                       moves; only the tax line shows how much of it is tax. Added pricing (the default) is round(net * rate).
//   tax categories      A product can carry a category: taxable at the document rate, exempt, or taxable at the category's own rate.
//   rate table          The owner's own list of rates by state, city or ZIP. A lookup takes the most specific row that matches the
//                       address: ZIP, then city, then county (when the caller knows it), then state.
import { fail } from './store.js';

const big = (v) => BigInt(v ?? 0);
const roundDiv = (n, d) => (n * 2n + d) / (2n * d); // half up, n >= 0

export const CATEGORY_KINDS = ['default', 'exempt', 'rate'];
export const MAX_RATE_BP = 3000;

// The tax inside a gross taxable amount at rate_bp (BigInt cents).
export function inclusiveTax(grossCents, rateBp) {
  const g = big(grossCents); const r = big(rateBp);
  if (g <= 0n || r <= 0n) return 0n;
  const net = roundDiv(g * 10000n, 10000n + r);
  return g - net;
}
// The tax added on top of a net taxable amount at rate_bp (BigInt cents).
export function addedTax(netCents, rateBp) {
  return roundDiv(big(netCents) * big(rateBp), 10000n);
}

// What a category does to a line: { taxable, tax_bp } where tax_bp null means "the document rate".
export function categoryEffect(cat, productTaxable = 1) {
  if (!cat) return { taxable: Number(productTaxable) ? 1 : 0, tax_bp: null };
  if (cat.kind === 'exempt') return { taxable: 0, tax_bp: null };
  if (cat.kind === 'rate') return { taxable: 1, tax_bp: Number(cat.rate_bp) || 0 };
  return { taxable: 1, tax_bp: null };
}

// Percent text ("6", "7.25") to basis points; refuses anything above 30%.
export function percentToBp(v, label = 'Tax rate') {
  const s = String(v ?? '').trim().replace(/%$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, `${label} is a percent like 6 or 7.25`);
  const bp = Math.round(Number(s) * 100);
  if (bp > MAX_RATE_BP) fail(400, `${label} above 30% is not accepted`);
  return bp;
}

// ---------- rate table ----------
const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const zip5 = (v) => { const m = String(v ?? '').match(/^\s*(\d{5})(?:-?\d{4})?\s*$/); return m ? m[1] : ''; };
export const zipOf = zip5;
const specificity = (loc) => (loc.zip ? 8 : 0) + (loc.city ? 4 : 0) + (loc.county ? 2 : 0) + 1;

// locations: rows of crm_tax_locations. addr: { country, state, county, city, zip }. A row matches when every part it names equals the
// address's part (the state alone matches the whole state). The most specific row wins; ties go to the lowest id. -> row or null.
export function lookupRate(locations, addr = {}) {
  const country = String(addr.country || 'US').trim().toUpperCase() || 'US';
  const state = String(addr.state || '').trim().toUpperCase();
  const zip = zip5(addr.zip);
  const city = norm(addr.city); const county = norm(addr.county);
  if (!state && !zip) return null;
  let best = null;
  for (const l of locations || []) {
    if (Number(l.active) === 0) continue;
    if (String(l.country || 'US').toUpperCase() !== country) continue;
    if (l.state && String(l.state).toUpperCase() !== state) continue;
    if (l.zip && zip5(l.zip) !== zip) continue;
    if (l.city && norm(l.city) !== city) continue;
    if (l.county && norm(l.county) !== county) continue;
    if (!l.state && !l.zip) continue; // a row with neither a state nor a ZIP would match everyone
    const s = specificity(l);
    if (!best || s > best.s || (s === best.s && Number(l.id) < Number(best.l.id))) best = { l, s };
  }
  return best ? best.l : null;
}

// CSV text: a header row with state, rate and any of county, city, zip, label, country (any order). Percent rates ("7.25").
// -> { rows, errors }. Up to MAX_IMPORT rows; every bad row is named by its line number and nothing is guessed.
export const MAX_IMPORT = 2000;
export function parseRateCsv(text) {
  const lines = String(text ?? '').replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (!lines.length) return { rows: [], errors: ['The file is empty'] };
  const split = (line) => { const out = []; let cur = ''; let q = false; for (let i = 0; i < line.length; i++) { const c = line[i]; if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out.map((x) => x.trim()); };
  const head = split(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z]/g, ''));
  const col = (n) => head.indexOf(n);
  const iRate = [col('rate'), col('ratepercent'), col('taxrate')].find((i) => i >= 0);
  if (iRate === undefined) return { rows: [], errors: ['The first row needs a rate column'] };
  const iState = col('state'); const iZip = [col('zip'), col('postal'), col('zipcode')].find((i) => i >= 0) ?? -1;
  if (iState < 0 && iZip < 0) return { rows: [], errors: ['The first row needs a state column (or a zip column)'] };
  const iCounty = col('county'); const iCity = col('city'); const iLabel = col('label'); const iCountry = col('country');
  if (lines.length - 1 > MAX_IMPORT) return { rows: [], errors: [`Up to ${MAX_IMPORT} rows at a time`] };
  const rows = []; const errors = []; const seen = new Set();
  for (let n = 1; n < lines.length; n++) {
    const c = split(lines[n]); const at = `Line ${n + 1}`;
    const get = (i) => (i >= 0 ? String(c[i] ?? '') : '');
    const state = get(iState).toUpperCase(); const zip = get(iZip);
    const country = (get(iCountry) || 'US').toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) { errors.push(`${at}: country is a two-letter code`); continue; }
    if (state && !/^[A-Z0-9-]{1,10}$/.test(state)) { errors.push(`${at}: state is not a region code`); continue; }
    if (zip && !zip5(zip)) { errors.push(`${at}: ZIP must be five digits`); continue; }
    if (!state && !zip) { errors.push(`${at}: needs a state or a ZIP`); continue; }
    let bp;
    try { bp = percentToBp(get(iRate), 'Rate'); } catch (e) { errors.push(`${at}: ${e.message}`); continue; }
    const row = { country, state, county: get(iCounty).slice(0, 80), city: get(iCity).slice(0, 80), zip: zip ? zip5(zip) : '', label: get(iLabel).slice(0, 80), rate_bp: bp };
    const key = [row.country, row.state, norm(row.county), norm(row.city), row.zip].join('|');
    if (seen.has(key)) { errors.push(`${at}: the same place appears twice`); continue; }
    seen.add(key);
    rows.push(row);
  }
  return { rows, errors };
}
