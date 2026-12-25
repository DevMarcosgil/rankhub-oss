// src/books/mileage.js — Books PR 6a: the mileage log (spec "Data model" books_mileage. "Routes and screens" /books/mileage,
// /books/mileage/new. Posting table "Mileage: [both] Dr Mileage, Cr Owner's Equity (the deduction is not cash, so no bank
// line ever matches it)"). A trip stores the rate it used and its deduction (miles x the IRS business rate in force on
// its date, src/books/mileage-rates.js) and posts through hooks.mileagePosted. Editing re-rates and restates, deleting
// reverses. A personal trip is logged with no rate and no deduction. Adding a rate re-rates the business trips it covers.
//   Permissions (src/tools/books-compliance.js): books.edit writes trips, books.close adds rates. An assigned-only login
//   (src/field/job-access.js) is always its own driver, sees only its own trips and tags only its jobs; another trip
//   answers 404 like a missing one.
//   Transactions: txRetry. post() takes a shared lock on books_settings and restate() a FOR UPDATE read of the live entry,
//   rows another writer may commit after this snapshot (MariaDB 11.8 innodb_snapshot_isolation: ER_CHECKREAD 1020).
//   Audit: crm_activity books.mileage.added / updated / deleted, books.mileage.rate.added.
import { q, one } from '../db.js';
import { txRetry, fail, str, idOf, activity } from '../crm/store.js';
import { visibleJobIds, requireJobAccess } from '../field/job-access.js';
import * as hooks from './hooks.js';
import * as ledger from './ledger.js';
import * as rates from './mileage-rates.js';

const W = (s) => [s.workspaceId, s.projectId];
const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v); // a form's hidden 0 + checkbox 1 arrive as ['0', '1']
const yes = (v) => /^(1|true|on|yes)$/i.test(String(last(v) ?? ''));
const restrictedOf = async (scope) => !!(await visibleJobIds(scope));
function dayIn(v, label) {
  const s = String(last(v) ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T12:00:00Z`)) || new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) !== s) fail(400, `${label} looks like 2026-03-31`);
  return s;
}

// The trip as it will be stored: on create every field from the form, on edit the fields sent over the stored row.
async function tripFields(db, scope, input, cur) {
  const has = (k) => input[k] !== undefined;
  const pick = (k, fallback) => (has(k) ? last(input[k]) : fallback);
  const restricted = await restrictedOf(scope);
  const tripOn = dayIn(pick('trip_on', cur ? day(cur.trip_on) : ''), 'Trip date');
  const milesTenths = has('miles') || !cur ? rates.milesIn(last(input.miles)) : Number(cur.miles_tenths);
  const business = has('business') ? (yes(input.business) ? 1 : 0) : cur ? Number(cur.business) : 1;
  const purpose = str(pick('purpose', cur ? cur.purpose : ''), { max: 255, label: 'Purpose' });
  if (business && !purpose) fail(400, 'Say what the trip was for: the IRS asks for the business purpose of every business trip');
  const fromText = str(pick('from_text', cur ? cur.from_text : ''), { max: 160, label: 'From' });
  const toText = str(pick('to_text', cur ? cur.to_text : ''), { max: 160, label: 'To' });
  const vehicle = str(pick('vehicle', cur ? cur.vehicle : ''), { max: 60, label: 'Vehicle' });
  let jobId = cur && cur.job_id != null ? Number(cur.job_id) : null;
  if (has('job_id')) {
    const raw = String(last(input.job_id) ?? '').trim();
    jobId = raw === '' || raw === '0' ? null : idOf(raw, 'Job');
    // The trip's own job posted back unchanged stays, even when it is archived, trashed or no longer assigned to this
    // login: an edit of the miles or the purpose must not drop or refuse the job tag it already carries.
    const unchanged = cur && cur.job_id != null && jobId === Number(cur.job_id);
    if (jobId != null && !unchanged) {
      await requireJobAccess(scope, jobId);
      if (!(await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [jobId, ...W(scope)]))) fail(404, 'Job not found');
    }
  }
  let driver = cur ? (cur.driver_user_id == null ? null : Number(cur.driver_user_id)) : Number(scope.userId);
  if (restricted) driver = Number(scope.userId);
  else if (has('driver_user_id') && String(last(input.driver_user_id) ?? '').trim() !== '') {
    driver = idOf(last(input.driver_user_id), 'Driver');
    if (!(await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [driver, scope.workspaceId]))) fail(400, 'Pick a driver from this workspace');
  }
  let rate = null; let deduction = 0n;
  if (business) { rate = await rates.rateFor(db, scope, tripOn, { lock: true }); deduction = rates.deductionFor(milesTenths, rate.rate_hundredths); }
  return { trip_on: tripOn, job_id: jobId, from_text: fromText, to_text: toText, miles_tenths: milesTenths, purpose, business, rate_id: rate ? rate.id : 0, deduction_cents: deduction, vehicle, driver_user_id: driver };
}
const describe = (f) => `${f.trip_on} ${rates.milesText(f.miles_tenths)} mi ${f.business ? `business ${ledger.cents(f.deduction_cents)}` : 'personal'}${f.purpose ? `: ${f.purpose}` : ''}`;
const COLS = ['trip_on', 'job_id', 'from_text', 'to_text', 'miles_tenths', 'purpose', 'business', 'rate_id', 'deduction_cents', 'vehicle', 'driver_user_id'];
const values = (f) => COLS.map((c) => (c === 'deduction_cents' ? f[c].toString() : f[c]));

async function lockTrip(db, scope, raw) {
  const t = await db.get('SELECT * FROM books_mileage WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(raw, 'Trip'), ...W(scope)]);
  if (!t || ((await restrictedOf(scope)) && Number(t.driver_user_id) !== Number(scope.userId))) fail(404, 'Trip not found');
  return t;
}

export async function createTrip(scope, input) {
  return txRetry(async (db) => {
    const f = await tripFields(db, scope, input, null);
    const r = await db.run(`INSERT INTO books_mileage (workspace_id, project_id, ${COLS.join(', ')}, created_by) VALUES (?,?,${COLS.map(() => '?').join(',')},?)`, [...W(scope), ...values(f), scope.userId ?? null]);
    const id = Number(r.insertId);
    await hooks.mileagePosted(db, scope, id);
    await activity(db, scope, 'books.mileage.added', id, describe(f));
    return { id, trip_on: f.trip_on, deduction_cents: Number(f.deduction_cents) };
  });
}
export async function updateTrip(scope, input) {
  return txRetry(async (db) => {
    const cur = await lockTrip(db, scope, input.id);
    const f = await tripFields(db, scope, input, cur);
    await db.run(`UPDATE books_mileage SET ${COLS.map((c) => `${c}=?`).join(', ')} WHERE id=?`, [...values(f), cur.id]);
    await hooks.mileagePosted(db, scope, cur.id);
    await activity(db, scope, 'books.mileage.updated', cur.id, describe(f));
    return { id: Number(cur.id), trip_on: f.trip_on, deduction_cents: Number(f.deduction_cents) };
  });
}
export async function deleteTrip(scope, input) {
  return txRetry(async (db) => {
    const cur = await lockTrip(db, scope, input.id);
    await hooks.mileageRemoved(db, scope, cur.id);
    await db.run('DELETE FROM books_mileage WHERE id=?', [cur.id]);
    await activity(db, scope, 'books.mileage.deleted', cur.id, describe({ trip_on: day(cur.trip_on), miles_tenths: Number(cur.miles_tenths), business: Number(cur.business), deduction_cents: BigInt(cur.deduction_cents), purpose: cur.purpose }));
    return { id: Number(cur.id) };
  });
}

const SELECT = `SELECT m.*, j.job_code, r.rate_hundredths, COALESCE(NULLIF(u.name, ''), u.email) AS driver FROM books_mileage m
  LEFT JOIN field_jobs j ON j.id=m.job_id AND j.workspace_id=m.workspace_id
  LEFT JOIN books_mileage_rates r ON r.id=m.rate_id AND r.project_id=m.project_id
  LEFT JOIN users u ON u.id=m.driver_user_id`;
const tripOut = (m) => ({
  id: Number(m.id), trip_on: day(m.trip_on), job_id: m.job_id == null ? null : Number(m.job_id), job_code: m.job_code || '', from_text: m.from_text, to_text: m.to_text,
  miles_tenths: Number(m.miles_tenths), miles: rates.milesText(m.miles_tenths), purpose: m.purpose, business: !!Number(m.business), rate_id: Number(m.rate_id) || null,
  rate_hundredths: m.rate_hundredths == null ? null : Number(m.rate_hundredths), rate: m.rate_hundredths == null ? '' : rates.rateText(m.rate_hundredths),
  deduction_cents: Number(m.deduction_cents), vehicle: m.vehicle, driver_user_id: m.driver_user_id == null ? null : Number(m.driver_user_id), driver: m.driver || '', journal_id: Number(m.journal_id) || null,
});

export async function getTrip(scope, id) {
  const t = await one(`${SELECT} WHERE m.id=? AND m.workspace_id=? AND m.project_id=?`, [idOf(id, 'Trip'), ...W(scope)]);
  if (!t || ((await restrictedOf(scope)) && Number(t.driver_user_id) !== Number(scope.userId))) fail(404, 'Trip not found');
  return tripOut(t);
}

// The year's list shows the newest LIST_CAP trips; the totals and the by-vehicle table are summed in SQL over every trip
// of the year, so a long year never shows a smaller deduction than the ledger posted. `truncated` says the list was cut.
export const LIST_CAP = 2000;
export async function listTrips(scope, { year } = {}) {
  const now = Number(new Date().toISOString().slice(0, 4));
  const y = /^\d{4}$/.test(String(year ?? '')) ? Number(year) : now;
  const restricted = await restrictedOf(scope);
  const mine = restricted ? ' AND m.driver_user_id=?' : '';
  const me = restricted ? [scope.userId] : [];
  const where = `WHERE m.workspace_id=? AND m.project_id=? AND m.trip_on >= ? AND m.trip_on <= ?${mine}`;
  const args = [...W(scope), `${y}-01-01`, `${y}-12-31`, ...me];
  const list = await q(`${SELECT} ${where} ORDER BY m.trip_on DESC, m.id DESC LIMIT ${LIST_CAP}`, args);
  const rows = list.map(tripOut);
  const veh = await q(`SELECT m.vehicle, COUNT(*) AS trips, COALESCE(SUM(m.miles_tenths), 0) AS miles_tenths, COALESCE(SUM(m.deduction_cents), 0) AS deduction_cents,
    COALESCE(SUM(CASE WHEN m.business=1 THEN m.miles_tenths ELSE 0 END), 0) AS biz, COALESCE(SUM(CASE WHEN m.business=1 THEN 0 ELSE m.miles_tenths END), 0) AS personal
    FROM books_mileage m ${where} GROUP BY m.vehicle ORDER BY m.vehicle`, args);
  let trips = 0; let biz = 0; let personal = 0; let ded = 0n;
  for (const v of veh) { trips += Number(v.trips); biz += Number(v.biz); personal += Number(v.personal); ded += BigInt(v.deduction_cents); }
  const yrs = await q(`SELECT DISTINCT YEAR(m.trip_on) AS y FROM books_mileage m WHERE m.workspace_id=? AND m.project_id=?${mine}`, [...W(scope), ...me]);
  const years = [...new Set([y, now, ...yrs.map((r) => Number(r.y))])].sort((a, b) => b - a);
  return {
    year: y, restricted, rows, years, truncated: trips > rows.length,
    totals: { trips, business_miles_tenths: biz, business_miles: rates.milesText(biz), personal_miles_tenths: personal, personal_miles: rates.milesText(personal), deduction_cents: Number(ded) },
    by_vehicle: veh.map((v) => ({ vehicle: v.vehicle || '(no vehicle)', trips: Number(v.trips), miles_tenths: Number(v.miles_tenths), miles: rates.milesText(v.miles_tenths), deduction_cents: Number(BigInt(v.deduction_cents)) })),
  };
}

export async function lastVehicle(scope) {
  const r = await one("SELECT vehicle FROM books_mileage WHERE workspace_id=? AND project_id=? AND driver_user_id=? AND vehicle<>'' ORDER BY id DESC LIMIT 1", [...W(scope), scope.userId]);
  return r ? r.vehicle : '';
}

// An owner adds a rate exactly as the IRS published it, naming the irs.gov page. The business trips from its date to the
// next rate of the same year are re-rated and restated in the same transaction: a closed period refuses the whole add.
export async function addRate(scope, input) {
  const from = dayIn(input.effective_from, 'Effective from');
  const h = rates.rateIn(last(input.rate));
  const url = String(last(input.source_url) ?? '').trim();
  if (!/^https:\/\/www\.irs\.gov\/\S+$/.test(url) || url.length > 255) fail(400, 'Give the irs.gov page the rate was read from (https://www.irs.gov/...): RankHub keeps no rate without its source');
  const label = str(last(input.source_label), { max: 80, label: 'Source name' });
  return txRetry(async (db) => {
    let r;
    try {
      r = await db.run('INSERT INTO books_mileage_rates (workspace_id, project_id, effective_from, rate_hundredths, source_url, source_label, created_by) VALUES (?,?,?,?,?,?,?)', [...W(scope), from, h, url, label, scope.userId ?? null]);
    } catch (e) {
      if (e && e.code === 'ER_DUP_ENTRY') fail(409, `A rate from ${from} is already on file for this book`);
      throw e;
    }
    const y = from.slice(0, 4);
    const next = await db.get('SELECT MIN(effective_from) AS d FROM books_mileage_rates WHERE workspace_id=? AND project_id=? AND effective_from > ? AND effective_from <= ?', [...W(scope), from, `${y}-12-31`]);
    const until = next && next.d ? day(next.d) : `${Number(y) + 1}-01-01`;
    const covered = await db.all('SELECT id, trip_on, miles_tenths FROM books_mileage WHERE workspace_id=? AND project_id=? AND business=1 AND trip_on >= ? AND trip_on < ? ORDER BY id FOR UPDATE', [...W(scope), from, until]);
    // A trip in a closed period keeps the rate it was posted at: re-rating it would change a closed record even when the
    // amount comes out the same, so the whole add is refused (the owner reopens the period first).
    const closing = ledger.isoDate((await ledger.settingsOf(db, scope, { share: true }))?.closing_date);
    const shut = closing ? covered.filter((t) => day(t.trip_on) <= closing).length : 0;
    if (shut) fail(409, `The books are closed through ${closing}: this rate would re-rate ${shut} trip${shut === 1 ? '' : 's'} dated on or before it. Clear or move the closing date on Books › Close first.`);
    for (const t of covered) {
      await db.run('UPDATE books_mileage SET rate_id=?, deduction_cents=? WHERE id=?', [Number(r.insertId), rates.deductionFor(t.miles_tenths, h).toString(), t.id]);
      await hooks.mileagePosted(db, scope, t.id);
    }
    await activity(db, scope, 'books.mileage.rate.added', r.insertId, `${rates.rateText(h)} a mile from ${from} (${label || url}), ${covered.length} trips re-rated`);
    return { id: Number(r.insertId), rerated: covered.length };
  });
}
