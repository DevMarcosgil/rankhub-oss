// test/books-p6-mileage-pages.test.js — Books PR 6a Task 3: the phone form logs a trip and edits / deletes it, the log
// shows the year's trips, totals and the IRS rate table with sources, owners add a rate, amounts hidden without money.view,
// books.edit / books.close enforced, an assigned-only login sees its own trips, the spec paths redirect, HTML renders.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { makeBook, memberWith, newJob, assignedOnly } = await import('./books-p6-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const post = async (b, url, body) => { const r = await b.post(url, body); return { status: r.statusCode, vm: /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };
const form = (t, extra = '') => `/books/mileage-new?format=json&project=${t.projectId}${extra}`;

test('Mileage: log on the phone form, the log with totals and the rate table, edit and delete, HTML renders', async () => {
  const t = await makeBook('mp-log@example.com', { app });
  const job = await newJob(t);
  const code = (await one('SELECT job_code FROM field_jobs WHERE id=?', [job.id])).job_code;
  let r = await post(t.b, form(t), { action: 'add-trip', trip_on: '2026-07-01', miles: '123.4', purpose: 'Roof inspection', job_id: String(job.id), vehicle: 'Truck 1', business: ['0', '1'] });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.vm.redirect, `/books/mileage?project=${t.projectId}&year=2026&saved=add-trip`);
  const id = r.vm.result.id;
  const log = await t.read('mileage', '&year=2026');
  assert.deepEqual(log.extra.rows.map((x) => [x.trip_on, x.miles, x.rate, x.deduction_cents, x.job_code]), [['2026-07-01', '123.4', '76¢', 9378, code]]);
  assert.deepEqual([log.extra.totals.business_miles, log.extra.totals.deduction_cents], ['123.4', 9378]);
  assert.deepEqual(log.extra.rates.map((x) => [x.effective_from, x.rate_hundredths, x.source_url]), [['2026-07-01', 7600, 'https://www.irs.gov/irb/2026-29_irb'], ['2026-01-01', 7250, 'https://www.irs.gov/newsroom/irs-sets-2026-business-standard-mileage-rate-at-725-cents-per-mile-up-25-cents']]);
  assert.deepEqual(log.tables.map((x) => x.title), ['Trips in 2026', 'By vehicle', 'IRS business rates']);
  const card = await t.read('mileage-new', `&id=${id}`);
  assert.deepEqual([card.extra.trip.id, card.extra.trip.miles, card.extra.jobs.some((j) => j.id === Number(job.id))], [id, '123.4', true]);
  r = await post(t.b, form(t, `&id=${id}`), { action: 'update-trip', miles: '100' });
  assert.equal(r.status, 200, r.body);
  assert.equal(Number((await one('SELECT deduction_cents FROM books_mileage WHERE id=?', [id])).deduction_cents), 7600);
  for (const url of [`/books/mileage?project=${t.projectId}&year=2026`, `/books/mileage-new?project=${t.projectId}`, `/books/mileage-new?project=${t.projectId}&id=${id}`]) {
    const html = await t.b.get(url);
    assert.equal(html.statusCode, 200, url);
    assert.doesNotMatch(html.body, /This tool hit an error/, url);
  }
  const phone = (await t.b.get(`/books/mileage-new?project=${t.projectId}`)).body;
  assert.match(phone, /name="miles"[^>]*inputmode="decimal"/);
  assert.match(phone, /type="date" name="trip_on"/);
  r = await post(t.b, form(t, `&id=${id}`), { action: 'delete-trip' });
  assert.equal(r.status, 200, r.body);
  assert.equal(await one('SELECT id FROM books_mileage WHERE id=?', [id]), null);
  assert.equal((await t.b.get(`/books/mileage-new?format=json&project=${t.projectId}&id=${id}`)).statusCode, 404);
});

test('rates: books.close adds a published rate; books.edit cannot; a reader sees no amounts and cannot log', async () => {
  const t = await makeBook('mp-rates@example.com', { app });
  await post(t.b, form(t), { action: 'add-trip', trip_on: '2026-03-03', miles: '10', purpose: 'Estimate' });
  const editor = await memberWith(app, t, ['books.view', 'books.edit', 'money.view'], 'mp-editor@example.com');
  const rate = { action: 'add-rate', effective_from: '2025-01-01', rate: '70', source_url: 'https://www.irs.gov/newsroom/irs-increases-the-standard-mileage-rate-for-business-use-in-2025-key-rate-increases-3-cents-to-70-cents-per-mile', source_label: 'IR-2024-312' };
  assert.equal((await post(editor.b, t.url('mileage'), rate)).status, 403);
  const r = await post(t.b, t.url('mileage'), rate);
  assert.equal(r.status, 200, r.body);
  assert.equal((await t.read('mileage')).extra.rates.length, 3);
  const reader = await memberWith(app, t, ['books.view'], 'mp-reader@example.com');
  const seen = (await reader.b.get(`/books/mileage?format=json&project=${t.projectId}&year=2026`)).json();
  assert.deepEqual([seen.extra.rows.length, seen.extra.rows[0].deduction_cents, seen.extra.rows[0].miles], [1, null, '10.0'], 'miles stay, amounts go');
  assert.ok(!seen.tables[0].columns.some((c) => /\$/.test(c.label) || c.key === 'rate'), 'no $ or rate columns');
  assert.equal((await post(reader.b, `/books/mileage-new?format=json&project=${t.projectId}`, { action: 'add-trip', trip_on: '2026-03-03', miles: '1', purpose: 'x' })).status, 403);
});

test('spec paths redirect; an assigned-only login sees its own trips and gets 404 for another trip (review focus 5)', async () => {
  const t = await makeBook('mp-paths@example.com', { app });
  for (const [path, to] of [['/books/mileage/new', `/books/mileage-new?project=${t.projectId}`], ['/books/reports/mileage', `/books/mileage?project=${t.projectId}`]]) {
    const res = await t.b.get(`${path}?project=${t.projectId}`);
    assert.equal(res.statusCode, 302, path);
    assert.equal(res.headers.location, to, path);
  }
  const mine = await newJob(t, 'Mine');
  const owners = (await post(t.b, form(t), { action: 'add-trip', trip_on: '2026-04-01', miles: '30', purpose: 'Bid walk' })).vm.result.id;
  const lead = await assignedOnly(app, t, mine.id, 'mp-lead@example.com');
  const leads = (await post(lead.b, form(t), { action: 'add-trip', trip_on: '2026-04-02', miles: '12', purpose: 'Tear-off', job_id: String(mine.id) })).vm.result.id;
  const seen = (await lead.b.get(`/books/mileage?format=json&project=${t.projectId}&year=2026`)).json();
  assert.deepEqual(seen.extra.rows.map((x) => x.id), [leads]);
  assert.equal(seen.extra.restricted, true);
  assert.equal((await lead.b.get(`/books/mileage-new?format=json&project=${t.projectId}&id=${owners}`)).statusCode, 404);
});

test('editing a trip keeps its job tag when the job is archived or no longer assigned to the driver (review fix)', async () => {
  const t = await makeBook('mp-keepjob@example.com', { app });
  const job = await newJob(t, 'Archived');
  const code = (await one('SELECT job_code FROM field_jobs WHERE id=?', [job.id])).job_code;
  const id = (await post(t.b, form(t), { action: 'add-trip', trip_on: '2026-07-01', miles: '10', purpose: 'Final walk', job_id: String(job.id) })).vm.result.id;
  await one('UPDATE field_jobs SET archived_at=NOW() WHERE id=?', [job.id]);
  const card = await t.read('mileage-new', `&id=${id}`);
  assert.ok(card.extra.jobs.some((j) => j.id === Number(job.id) && j.job_code === code), 'the archived job is still a choice');
  const html = (await t.b.get(`/books/mileage-new?project=${t.projectId}&id=${id}`)).body;
  assert.match(html, new RegExp(`<option value="${job.id}" selected`), 'the form posts the trip\'s own job back');
  let r = await post(t.b, form(t, `&id=${id}`), { action: 'update-trip', miles: '12', job_id: String(job.id) });
  assert.equal(r.status, 200, r.body);
  assert.equal(Number((await one('SELECT job_id FROM books_mileage WHERE id=?', [id])).job_id), Number(job.id));
  // An assigned-only driver taken off the job edits their own trip: the job stays on the trip and on the entry.
  const other = await newJob(t, 'Other');
  const lead = await assignedOnly(app, t, job.id, 'mp-keepjob-lead@example.com');
  await one('UPDATE field_jobs SET archived_at=NULL WHERE id=?', [job.id]);
  const leads = (await post(lead.b, form(t), { action: 'add-trip', trip_on: '2026-07-02', miles: '5', purpose: 'Tear-off', job_id: String(job.id) })).vm.result.id;
  await one('UPDATE field_job_assignments SET job_id=? WHERE user_id=?', [other.id, lead.userId]);
  const leadCard = (await lead.b.get(`/books/mileage-new?format=json&project=${t.projectId}&id=${leads}`)).json();
  assert.ok(leadCard.extra.jobs.some((j) => j.id === Number(job.id)), 'the trip\'s own job is a choice for its driver');
  r = await post(lead.b, form(t, `&id=${leads}`), { action: 'update-trip', purpose: 'Tear-off and haul', job_id: String(job.id) });
  assert.equal(r.status, 200, r.body);
  assert.equal(Number((await one('SELECT job_id FROM books_mileage WHERE id=?', [leads])).job_id), Number(job.id));
  const tagged = await one("SELECT COUNT(*) AS n FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id WHERE j.project_id=? AND j.source_kind='mileage' AND j.source_id=? AND j.reversal_of_id=0 AND j.locked=0 AND l.job_id=?", [t.projectId, leads, job.id]);
  assert.equal(Number(tagged.n), 2, 'the restated entry keeps the job tag');
  // Picking a job the driver cannot see is still refused.
  const third = await newJob(t, 'Third');
  assert.equal((await post(lead.b, form(t, `&id=${leads}`), { action: 'update-trip', job_id: String(third.id) })).status, 404);
});
