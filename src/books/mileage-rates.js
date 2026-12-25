// src/books/mileage-rates.js — Books PR 6a: the IRS standard mileage rate table of a book (spec "Data model"
// books_mileage_rates. Decision 7: "IRS mileage has two 2026 periods ... Rates are a dated table, never a constant").
// Only db.js and crm/store's fail: src/books/charts.js seeds these rates when a chart is set up, and charts.js must not
// reach the posting hooks (see the import-cycle note in src/books/hooks.js).
//   Units: rate_hundredths = hundredths of a cent per mile (72.5 cents = 7250). miles_tenths = tenths of a mile.
//   deductionFor = miles_tenths x rate_hundredths / 1000 cents, half-up, BigInt.
//   The rate in force on a trip: the latest rate of the book dated on or before the trip AND in the trip's calendar year.
//   The IRS publishes a rate per year (in 2026 per half year), so a January trip never takes last year's rate: with no
//   rate on file for that year a business trip is refused until an owner adds the published figure with its irs.gov page.
import { q } from '../db.js';
import { fail } from '../crm/store.js';

// Read 2026-10-11 on https://www.irs.gov/tax-professionals/standard-mileage-rates, "Mileage rates for all years":
// "2026 (Jan. 1 – June 30) | 72.5 | ... | IR-2025-128" and "2026 (July 1 – Dec. 31) | 76 | ... | IR-2026-29", the latter
// linking to Internal Revenue Bulletin 2026-29, whose Announcement 2026-11 applies "Business 76 cents per mile" to expenses
// "on or after July 1, 2026". IR-2025-128 (Dec. 29, 2025): "Beginning Jan. 1, 2026 ... 72.5 cents per mile driven for
// business use".
export const RATES_PAGE = 'https://www.irs.gov/tax-professionals/standard-mileage-rates';
export const IRS_RATES = [
  { effective_from: '2026-01-01', rate_hundredths: 7250, source_label: 'IR-2025-128', source_url: 'https://www.irs.gov/newsroom/irs-sets-2026-business-standard-mileage-rate-at-725-cents-per-mile-up-25-cents' },
  { effective_from: '2026-07-01', rate_hundredths: 7600, source_label: 'Announcement 2026-11 (IRB 2026-29)', source_url: 'https://www.irs.gov/irb/2026-29_irb' },
];
export const MAX_MILES_TENTHS = 99999; // 9,999.9 miles on one trip

const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export function milesIn(v, label = 'Miles') {
  const s = String(v ?? '').trim();
  if (!/^\d{1,4}(\.\d)?$/.test(s)) fail(400, `${label} look like 12.5 (one decimal place, up to 9999.9)`);
  const [w, f = '0'] = s.split('.');
  const t = Number(w) * 10 + Number(f);
  if (t <= 0) fail(400, `${label} must be more than 0`);
  return t;
}
export function rateIn(v) {
  const s = String(v ?? '').trim().replace(/¢$/, '');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) fail(400, 'The rate is cents per mile, like 72.5');
  const [w, f = ''] = s.split('.');
  const h = Number(w) * 100 + Number((f + '00').slice(0, 2));
  if (h <= 0) fail(400, 'The rate must be more than 0 cents');
  return h;
}
export function deductionFor(milesTenths, rateHundredths) {
  return (BigInt(milesTenths) * BigInt(rateHundredths) + 500n) / 1000n;
}
export const milesText = (tenths) => `${Math.floor(Number(tenths) / 10)}.${Number(tenths) % 10}`;
export function rateText(h) {
  const n = Number(h); const c = Math.floor(n / 100); const r = n % 100;
  return `${c}${r ? `.${String(r).padStart(2, '0').replace(/0$/, '')}` : ''}¢`;
}

export async function seedRates(db, scope) {
  for (const r of IRS_RATES) {
    await db.run('INSERT IGNORE INTO books_mileage_rates (workspace_id, project_id, effective_from, rate_hundredths, source_url, source_label) VALUES (?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, r.effective_from, r.rate_hundredths, r.source_url, r.source_label]);
  }
}
// db: a tx() handle, or { get: one } for a read outside a transaction. { lock: true } (a trip being saved) first takes a
// shared lock over the year's rate rows and the gaps between them, so an owner's addRate for that year waits for this
// trip to commit and then re-rates it, and a rate added before it makes this read wait and see it (MariaDB 11.8 answers a
// rate committed after this snapshot with ER_CHECKREAD 1020, which the caller's txRetry retries).
export async function rateFor(db, scope, tripOn, { lock = false } = {}) {
  const d = day(tripOn);
  const y = d.slice(0, 4);
  if (lock) await db.all('SELECT id FROM books_mileage_rates FORCE INDEX (uq_books_mileage_rate) WHERE project_id=? AND effective_from >= ? AND effective_from <= ? LOCK IN SHARE MODE', [scope.projectId, `${y}-01-01`, `${y}-12-31`]);
  const r = await db.get('SELECT * FROM books_mileage_rates WHERE workspace_id=? AND project_id=? AND effective_from <= ? AND effective_from >= ? ORDER BY effective_from DESC LIMIT 1',
    [scope.workspaceId, scope.projectId, d, `${y}-01-01`]);
  if (!r) fail(409, `No IRS standard mileage rate for ${y} is on file for this book. An owner adds the published rate on Books › Mileage, with the irs.gov page it is on (${RATES_PAGE}).`);
  return { id: Number(r.id), effective_from: day(r.effective_from), rate_hundredths: Number(r.rate_hundredths), source_url: r.source_url, source_label: r.source_label };
}
export async function listRates(scope) {
  const list = await q('SELECT * FROM books_mileage_rates WHERE workspace_id=? AND project_id=? ORDER BY effective_from DESC LIMIT 200', [scope.workspaceId, scope.projectId]);
  return list.map((r) => ({ id: Number(r.id), effective_from: day(r.effective_from), rate_hundredths: Number(r.rate_hundredths), rate: rateText(r.rate_hundredths), source_url: r.source_url, source_label: r.source_label }));
}
