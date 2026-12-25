// test/books-p6-mileage.test.js — Books PR 6a Task 2: a business trip posts [both] Dr Mileage, Cr Owner's Equity at the
// IRS rate of its date (across July 1), personal trips post nothing, edits re-rate and restate, delete reverses, refusals
// save nothing (no rate for the year, a closed period, no purpose, bad miles, another book's job), an assigned-only login
// keeps to its own trips, adding a published rate re-rates the trips it covers, the back-fill and Remove from Books.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, getPool } = await import('../src/db.js');
const ledger = await import('../src/books/ledger.js');
const mileage = await import('../src/books/mileage.js');
const backfill = await import('../src/books/backfill.js');
const exclusions = await import('../src/books/exclusions.js');
const { makeBook, newJob, rows, entryDate, balanced, assignedOnly, count } = await import('./books-p6-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const trips = (t) => count('SELECT COUNT(*) AS n FROM books_mileage WHERE project_id=?', [t.projectId]);
const IRB_2026_29 = 'https://www.irs.gov/irb/2026-29_irb';
// IR-2024-312, listed on https://www.irs.gov/tax-professionals/standard-mileage-rates: 2025 business 70 cents.
const IR_2024_312 = 'https://www.irs.gov/newsroom/irs-increases-the-standard-mileage-rate-for-business-use-in-2025-key-rate-increases-3-cents-to-70-cents-per-mile';

test("a business trip posts [both] Dr Mileage, Cr Owner's Equity at the rate of its date (June 30 72.5, July 1 76), tagged with its job", async () => {
  const t = await makeBook('mi-post@example.com');
  const job = await newJob(t);
  const a = await mileage.createTrip(t.s, { trip_on: '2026-06-30', miles: '123.4', purpose: 'Roof inspection', job_id: String(job.id), from_text: 'Office', to_text: 'Main St', vehicle: 'Truck 1' });
  const b = await mileage.createTrip(t.s, { trip_on: '2026-07-01', miles: '123.4', purpose: 'Roof inspection' });
  assert.deepEqual([a.deduction_cents, b.deduction_cents], [8947, 9378]);
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), [['6160', 8947, 0, 'both'], ['3100', 0, 8947, 'both']]);
  assert.deepEqual(await rows(t.projectId, 'mileage', b.id), [['6160', 9378, 0, 'both'], ['3100', 0, 9378, 'both']]);
  assert.equal(await entryDate(t.projectId, 'mileage', b.id), '2026-07-01');
  const tagged = await q("SELECT DISTINCT l.job_id FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id WHERE j.project_id=? AND j.source_kind='mileage' AND j.source_id=?", [t.projectId, a.id]);
  assert.deepEqual(tagged.map((r) => Number(r.job_id)), [Number(job.id)]);
  const row = await one('SELECT journal_id, rate_id, driver_user_id FROM books_mileage WHERE id=?', [a.id]);
  assert.ok(Number(row.journal_id) > 0, 'journal_id follows the live entry');
  assert.equal(Number(row.driver_user_id), Number(t.userId), 'the driver defaults to the login');
  assert.equal(Number((await one('SELECT rate_hundredths FROM books_mileage_rates WHERE id=?', [row.rate_id])).rate_hundredths), 7250);
  const log = await mileage.listTrips(t.s, { year: 2026 });
  assert.deepEqual([log.totals.trips, log.totals.business_miles, log.totals.deduction_cents], [2, '246.8', 8947 + 9378]);
  assert.deepEqual(log.by_vehicle.map((v) => [v.vehicle, v.trips, v.miles, v.deduction_cents]).sort(), [['(no vehicle)', 1, '123.4', 9378], ['Truck 1', 1, '123.4', 8947]]);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.mileage.added'", [t.projectId]));
  await balanced(t.projectId);
});

test('personal trips post nothing; an edit re-rates and restates; made personal it reverses; delete reverses and removes', async () => {
  const t = await makeBook('mi-edit@example.com');
  const p = await mileage.createTrip(t.s, { trip_on: '2026-03-02', miles: '10', business: '0' });
  assert.equal(p.deduction_cents, 0);
  assert.deepEqual(await rows(t.projectId, 'mileage', p.id), []);
  const a = await mileage.createTrip(t.s, { trip_on: '2026-06-15', miles: '100', purpose: 'Supplier pickup', business: ['0', '1'] });
  assert.equal(a.deduction_cents, 7250);
  await mileage.updateTrip(t.s, { id: a.id, trip_on: '2026-07-15' });
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), [['6160', 7600, 0, 'both'], ['3100', 0, 7600, 'both']]);
  assert.equal(await entryDate(t.projectId, 'mileage', a.id), '2026-07-15');
  await mileage.updateTrip(t.s, { id: a.id, business: '0' });
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), [], 'a trip made personal reverses its entry');
  assert.deepEqual([Number((await one('SELECT journal_id FROM books_mileage WHERE id=?', [a.id])).journal_id), Number((await one('SELECT deduction_cents FROM books_mileage WHERE id=?', [a.id])).deduction_cents)], [0, 0]);
  await mileage.updateTrip(t.s, { id: a.id, business: '1' });
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), [['6160', 7600, 0, 'both'], ['3100', 0, 7600, 'both']]);
  await mileage.deleteTrip(t.s, { id: a.id });
  assert.equal(await one('SELECT id FROM books_mileage WHERE id=?', [a.id]), null);
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), []);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.mileage.deleted'", [t.projectId]));
  await balanced(t.projectId);
});

test('refused, nothing saved: no rate for the year, a closed period, no purpose, bad miles, another book\'s job (review focus 1, 4)', async () => {
  const t = await makeBook('mi-refuse@example.com');
  const other = await makeBook('mi-refuse-other@example.com');
  const theirs = await newJob(other);
  await assert.rejects(mileage.createTrip(t.s, { trip_on: '2027-01-04', miles: '20', purpose: 'Estimate' }), /No IRS standard mileage rate for 2027 is on file/);
  assert.equal(await trips(t), 0);
  const personal = await mileage.createTrip(t.s, { trip_on: '2027-01-04', miles: '20', business: '0' });
  assert.equal(personal.deduction_cents, 0, 'a personal trip needs no rate');
  await assert.rejects(mileage.createTrip(t.s, { trip_on: '2026-03-01', miles: '20' }), /business purpose/);
  await assert.rejects(mileage.createTrip(t.s, { trip_on: '2026-03-01', miles: '12.25', purpose: 'x' }), /one decimal place/);
  await assert.rejects(mileage.createTrip(t.s, { trip_on: '2026-02-30', miles: '5', purpose: 'x' }), /Trip date looks like/);
  await assert.rejects(mileage.createTrip(t.s, { trip_on: '2026-03-01', miles: '5', purpose: 'x', job_id: String(theirs.id) }), /Job not found/);
  await ledger.setClosingDate(t.s, { closing_date: '2026-03-31' });
  await assert.rejects(mileage.createTrip(t.s, { trip_on: '2026-03-15', miles: '5', purpose: 'Estimate' }), /closed through 2026-03-31/);
  assert.equal(await trips(t), 1, 'only the personal trip was saved');
});

test('an assigned-only login logs its own trips on its own jobs and sees only those (review focus 5)', async () => {
  const t = await makeBook('mi-lead@example.com');
  const mine = await newJob(t, 'Mine'); const theirs = await newJob(t, 'Theirs');
  const lead = await assignedOnly(null, t, mine.id, 'mi-lead-crew@example.com');
  const owners = await mileage.createTrip(t.s, { trip_on: '2026-04-01', miles: '30', purpose: 'Bid walk', job_id: String(theirs.id) });
  const leads = await mileage.createTrip(lead.scope, { trip_on: '2026-04-02', miles: '12', purpose: 'Tear-off', job_id: String(mine.id), driver_user_id: String(t.userId) });
  assert.equal(Number((await one('SELECT driver_user_id FROM books_mileage WHERE id=?', [leads.id])).driver_user_id), lead.userId, 'an assigned-only login is always its own driver');
  await assert.rejects(mileage.createTrip(lead.scope, { trip_on: '2026-04-03', miles: '5', purpose: 'x', job_id: String(theirs.id) }), /Job not found/);
  assert.deepEqual((await mileage.listTrips(lead.scope, { year: 2026 })).rows.map((r) => r.id), [leads.id]);
  await assert.rejects(mileage.getTrip(lead.scope, owners.id), /Trip not found/);
  await assert.rejects(mileage.updateTrip(lead.scope, { id: owners.id, miles: '1' }), /Trip not found/);
  await assert.rejects(mileage.deleteTrip(lead.scope, { id: owners.id }), /Trip not found/);
  assert.equal((await mileage.listTrips(t.s, { year: 2026 })).rows.length, 2, 'the owner sees every trip');
});

test('addRate: an owner adds a published rate with its irs.gov page; the trips it covers are re-rated and restated', async () => {
  const t = await makeBook('mi-rate@example.com');
  await q("DELETE FROM books_mileage_rates WHERE project_id=? AND effective_from='2026-07-01'", [t.projectId]); // a book before Announcement 2026-11
  const june = await mileage.createTrip(t.s, { trip_on: '2026-06-20', miles: '100', purpose: 'Delivery' });
  const july = await mileage.createTrip(t.s, { trip_on: '2026-07-02', miles: '100', purpose: 'Delivery' });
  assert.equal(july.deduction_cents, 7250, 'priced at the rate on file');
  await assert.rejects(mileage.addRate(t.s, { effective_from: '2026-07-01', rate: '76', source_url: 'https://example.com/rates' }), /irs\.gov/);
  const r = await mileage.addRate(t.s, { effective_from: '2026-07-01', rate: '76', source_url: IRB_2026_29, source_label: 'Announcement 2026-11 (IRB 2026-29)' });
  assert.equal(r.rerated, 1);
  assert.deepEqual(await rows(t.projectId, 'mileage', july.id), [['6160', 7600, 0, 'both'], ['3100', 0, 7600, 'both']]);
  assert.deepEqual(await rows(t.projectId, 'mileage', june.id), [['6160', 7250, 0, 'both'], ['3100', 0, 7250, 'both']], 'June keeps 72.5');
  await assert.rejects(mileage.addRate(t.s, { effective_from: '2026-07-01', rate: '76', source_url: IRB_2026_29 }), /already on file/);
  await mileage.addRate(t.s, { effective_from: '2025-01-01', rate: '70', source_url: IR_2024_312, source_label: 'IR-2024-312' });
  assert.equal((await mileage.createTrip(t.s, { trip_on: '2025-12-31', miles: '50', purpose: 'Year-end inspection' })).deduction_cents, 3500);
  // A rate that would re-price a trip in a closed period is refused whole (review focus 4).
  await ledger.setClosingDate(t.s, { closing_date: '2026-07-31' });
  await q("DELETE FROM books_mileage_rates WHERE project_id=? AND effective_from='2026-07-01'", [t.projectId]);
  await assert.rejects(mileage.addRate(t.s, { effective_from: '2026-07-01', rate: '76', source_url: IRB_2026_29 }), /closed through 2026-07-31/);
  assert.equal(await one("SELECT id FROM books_mileage_rates WHERE project_id=? AND effective_from='2026-07-01'", [t.projectId]), null);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.mileage.rate.added'", [t.projectId]));
});

test('a book not started saves trips without posting; the back-fill posts them; Remove from Books and Include again', async () => {
  const t = await makeBook('mi-backfill@example.com', { live: false });
  const a = await mileage.createTrip(t.s, { trip_on: '2026-02-01', miles: '50', purpose: 'Site visit' });
  assert.equal(a.deduction_cents, 3625, '50 mi x 72.5 cents');
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), []);
  const counts = await backfill.runBackfill(t.s, { from: '2026-01-01' });
  assert.equal(counts.by_kind.mileage.posted, 1);
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), [['6160', 3625, 0, 'both'], ['3100', 0, 3625, 'both']]);
  const jid = Number((await one('SELECT journal_id FROM books_mileage WHERE id=?', [a.id])).journal_id);
  assert.ok(jid > 0);
  assert.ok(exclusions.SOURCE_KINDS.includes('mileage'));
  assert.match((await exclusions.sourceLink(t.s, { source_kind: 'mileage', source_id: a.id })).href, new RegExp(`^/books/mileage-new\\?project=${t.projectId}&id=${a.id}$`));
  await exclusions.removeSource(t.s, { journal_id: jid, reason: 'Logged twice' });
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), []);
  await exclusions.includeAgain(t.s, { journal_id: jid });
  assert.deepEqual(await rows(t.projectId, 'mileage', a.id), [['6160', 3625, 0, 'both'], ['3100', 0, 3625, 'both']]);
  await balanced(t.projectId);
});

test('listTrips: the year totals and By vehicle count every trip even past the list cap (review fix)', async () => {
  const t = await makeBook('mi-cap@example.com');
  const first = await mileage.createTrip(t.s, { trip_on: '2026-01-02', miles: '100', purpose: 'Oldest trip', vehicle: 'Truck 1' });
  assert.equal(first.deduction_cents, 7250);
  const n = mileage.LIST_CAP + 1; // 2001 more trips, newer than the first: 10.0 mi at 725 cents each, plus one personal
  const vals = []; const args = [];
  for (let i = 0; i < n; i += 1) { vals.push('(?,?,?,100,?,1,0,725,?,?)'); args.push(t.workspaceId, t.projectId, '2026-06-01', 'Bulk', i % 2 ? 'Truck 1' : 'Van', t.userId); }
  await q(`INSERT INTO books_mileage (workspace_id, project_id, trip_on, miles_tenths, purpose, business, rate_id, deduction_cents, vehicle, driver_user_id) VALUES ${vals.join(',')}`, args);
  await q("INSERT INTO books_mileage (workspace_id, project_id, trip_on, miles_tenths, purpose, business, rate_id, deduction_cents, vehicle, driver_user_id) VALUES (?,?,'2026-06-02',55,'',0,0,0,'',?)", [t.workspaceId, t.projectId, t.userId]);
  const log = await mileage.listTrips(t.s, { year: 2026 });
  assert.equal(log.rows.length, mileage.LIST_CAP);
  assert.ok(!log.rows.some((r) => r.id === first.id), 'the oldest trip is past the list cap');
  assert.equal(log.truncated, true);
  assert.deepEqual([log.totals.trips, log.totals.business_miles_tenths, log.totals.personal_miles_tenths, log.totals.deduction_cents], [n + 2, 1000 + n * 100, 55, 7250 + n * 725]);
  const veh = Object.fromEntries(log.by_vehicle.map((v) => [v.vehicle, [v.trips, v.miles_tenths, v.deduction_cents]]));
  assert.deepEqual(veh, { 'Truck 1': [1 + 1000, 1000 + 1000 * 100, 7250 + 1000 * 725], Van: [1001, 1001 * 100, 1001 * 725], '(no vehicle)': [1, 55, 0] });
  const small = await mileage.listTrips(t.s, { year: 2025 });
  assert.deepEqual([small.truncated, small.totals.trips, small.totals.deduction_cents, small.by_vehicle], [false, 0, 0, []]);
});

test('a trip saved while an owner adds the rate for its date ends at the new rate (review fix)', async () => {
  const t = await makeBook('mi-race@example.com');
  await q("DELETE FROM books_mileage_rates WHERE project_id=? AND effective_from='2026-07-01'", [t.projectId]); // a book before Announcement 2026-11
  await mileage.createTrip(t.s, { trip_on: '2026-07-10', miles: '10', purpose: 'Delivery' });
  await mileage.createTrip(t.s, { trip_on: '2026-07-20', miles: '10', purpose: 'Delivery' });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // A third connection holds the gap at 2026-07-15 so the new trip pauses at its INSERT, after it has priced itself.
  const gate = await getPool().getConnection();
  let trip; let rate;
  try {
    await gate.query('BEGIN');
    await gate.query("SELECT id FROM books_mileage WHERE workspace_id=? AND project_id=? AND trip_on='2026-07-15' FOR UPDATE", [t.workspaceId, t.projectId]);
    trip = mileage.createTrip(t.s, { trip_on: '2026-07-15', miles: '100', purpose: 'Supplier pickup' });
    await sleep(400);
    rate = mileage.addRate(t.s, { effective_from: '2026-07-01', rate: '76', source_url: IRB_2026_29, source_label: 'Announcement 2026-11 (IRB 2026-29)' });
    await sleep(400);
  } finally {
    await gate.query('ROLLBACK');
    gate.release();
  }
  const [made] = await Promise.all([trip, rate]);
  const row = await one('SELECT deduction_cents, rate_id FROM books_mileage WHERE id=?', [made.id]);
  const r76 = await one("SELECT id FROM books_mileage_rates WHERE project_id=? AND effective_from='2026-07-01'", [t.projectId]);
  assert.deepEqual([Number(row.deduction_cents), Number(row.rate_id)], [7600, Number(r76.id)], 'the trip carries the rate added for its date');
  assert.deepEqual(await rows(t.projectId, 'mileage', made.id), [['6160', 7600, 0, 'both'], ['3100', 0, 7600, 'both']]);
  await balanced(t.projectId);
});
