// test/books-p6-vendor-1099.test.js — Books PR 6a Task 4: the 1099 threshold by calendar year (irs.gov figures, plan fact
// 8), the vendor 1099 fields (track, the last 4 digits of the tax ID only, a W-9 from this book's Documents), the W-9
// flag, and the Vendor page's 1099 section (the tax ID shown only to books.edit / books.close).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const vendors = await import('../src/books/vendors.js');
const { makeBook, memberWith, doc, newJob, assignedOnly } = await import('./books-p6-fixture.js');
const { q } = await import('../src/db.js');
const form1099 = await import('../src/books/form1099.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const SOURCE = 'https://www.irs.gov/businesses/small-businesses-self-employed/am-i-required-to-file-a-form-1099-or-other-information-return';

test('thresholdFor: $600 through 2025, $2,000 for 2026, a later year shows $2,000 unconfirmed; every one cites irs.gov', () => {
  const r = (y) => { const x = vendors.thresholdFor(y); return [x.cents, x.confirmed, x.source_url]; };
  assert.deepEqual(r(2024), [60000n, true, SOURCE]);
  assert.deepEqual(r(2025), [60000n, true, SOURCE]);
  assert.deepEqual(r(2026), [200000n, true, SOURCE]);
  assert.deepEqual(r(2027), [200000n, false, SOURCE]);
  assert.match(vendors.thresholdFor(2027).note, /after 2026.*Pub(lication)? 1099/);
  assert.equal(vendors.thresholdFor(2026).note, '');
});

test('1099 fields: track, last 4 digits only (a full tax ID is refused and nothing is stored), a W-9 from this book (review focus 2)', async () => {
  const t = await makeBook('v99-fields@example.com');
  const other = await makeBook('v99-other@example.com');
  const w9 = await doc(t, null, 'w9-sam.pdf');
  const elsewhere = await doc(other, null, 'w9-other.pdf');
  const { id } = await vendors.createVendor(t.s, { name: 'Sam Sub', track_1099: '1', tax_id_last4: '4321', w9_document_id: String(w9) });
  let v = (await vendors.getVendor(t.s, id)).vendor;
  assert.deepEqual([v.track_1099, v.tax_id_last4, v.w9_document_id], [true, '4321', w9]);
  for (const bad of ['123-45-6789', '123456789', '12a4', '43210', '12-3456789']) {
    await assert.rejects(vendors.updateVendor(t.s, { id, tax_id_last4: bad }), /only the last 4 digits/, bad);
  }
  assert.equal((await one('SELECT tax_id_last4 FROM books_vendors WHERE id=?', [id])).tax_id_last4, '4321', 'the old value stays');
  await assert.rejects(vendors.updateVendor(t.s, { id, w9_document_id: String(elsewhere) }), /W-9 document is not in this project/);
  await vendors.updateVendor(t.s, { id, track_1099: ['0'], tax_id_last4: '', w9_document_id: '' });
  v = (await vendors.getVendor(t.s, id)).vendor;
  assert.deepEqual([v.track_1099, v.tax_id_last4, v.w9_document_id], [false, '', null]);
  await vendors.updateVendor(t.s, { id, track_1099: ['0', '1'] });
  assert.equal((await vendors.getVendor(t.s, id)).vendor.track_1099, true, "the form's hidden 0 + checkbox 1");
});

test('vendorFlags: a 1099 vendor with no W-9 is flagged; the Vendor page saves the 1099 section; a reader sees "on file"', async () => {
  const t = await makeBook('v99-page@example.com', { app });
  assert.deepEqual(vendors.vendorFlags({ track_1099: 1, w9_document_id: 0 }, '2026-06-30').map((f) => [f.key, f.severity]), [['w9_missing', 'medium']]);
  assert.deepEqual(vendors.vendorFlags({ track_1099: 0, w9_document_id: 0 }, '2026-06-30'), []);
  const { id } = await vendors.createVendor(t.s, { name: 'Ace Electric' });
  const w9 = await doc(t, null, 'w9-ace.pdf');
  const r = await t.b.post(`/books/vendor?format=json&project=${t.projectId}&id=${id}`, { action: 'update-vendor', track_1099: ['0', '1'], tax_id_last4: '9876', w9_document_id: String(w9) });
  assert.equal(r.statusCode, 200, r.body);
  const page = await t.read('vendor', `&id=${id}`);
  assert.deepEqual([page.extra.vendor.track_1099, page.extra.vendor.tax_id_last4, page.extra.vendor.w9_document_id], [true, '9876', w9]);
  assert.ok(page.extra.documents.some((d) => d.id === w9));
  const list = await t.read('vendors');
  assert.deepEqual([list.extra.rows[0].track_1099, list.tables[0].rows[0].ten99], [true, 'Yes']);
  assert.equal(list.kpis[1].label, 'Paperwork flags');
  const html = await t.b.get(`/books/vendor?project=${t.projectId}&id=${id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /name="tax_id_last4"/);
  const reader = await memberWith(app, t, ['books.view', 'money.view'], 'v99-reader@example.com');
  assert.equal((await reader.b.get(`/books/vendor?format=json&project=${t.projectId}&id=${id}`)).json().extra.vendor.tax_id_last4, 'on file');
});

test('an assigned-only editor saving a vendor keeps a W-9 filed on a job they cannot see (review fix)', async () => {
  const t = await makeBook('v99-keep@example.com', { app });
  const theirs = await newJob(t, 'Job 40'); const mine = await newJob(t, 'Job 12');
  const w9 = await doc(t, theirs.id, 'w9-on-job-40.pdf');
  const { id } = await vendors.createVendor(t.s, { name: 'Sam Sub', track_1099: '1', w9_document_id: String(w9) });
  const lead = await assignedOnly(app, t, mine.id, 'v99-keep-lead@example.com');
  const page = (await lead.b.get(`/books/vendor?format=json&project=${t.projectId}&id=${id}`)).json();
  const kept = page.extra.documents.find((d) => d.id === w9);
  assert.ok(kept && kept.locked && !/w9-on-job-40/.test(kept.name), 'the current W-9 is a choice, without its name');
  const html = (await lead.b.get(`/books/vendor?project=${t.projectId}&id=${id}`)).body;
  assert.match(html, new RegExp(`<option value="${w9}" selected`), 'the form posts the current W-9 back');
  for (const w of [String(w9), '']) {
    const r = await lead.b.post(`/books/vendor?format=json&project=${t.projectId}&id=${id}`, { action: 'update-vendor', phone: '859-555-0100', w9_document_id: w });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(Number((await one('SELECT w9_document_id FROM books_vendors WHERE id=?', [id])).w9_document_id), w9, `posted ${JSON.stringify(w)}`);
  }
  assert.deepEqual((await vendors.getVendor(t.s, id)).flags, []);
  assert.equal((await lead.b.post(`/books/vendor?format=json&project=${t.projectId}&id=${id}`, { action: 'update-vendor', w9_document_id: String(await doc(t, theirs.id, 'other-on-40.pdf')) })).statusCode, 404, 'another hidden file is still refused');
  await vendors.updateVendor(t.s, { id, w9_document_id: '' });
  assert.equal(Number((await one('SELECT w9_document_id FROM books_vendors WHERE id=?', [id])).w9_document_id), 0, 'the owner can still unlink it');
});

test('the W-9 picker leaves out owner-only files for other roles and files in Trash; a W-9 in Trash is not on file (review fix)', async () => {
  const t = await makeBook('v99-access@example.com', { app });
  const team = await doc(t, null, 'w9-team.pdf');
  const secret = await doc(t, null, 'owner tax return 2025.pdf');
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [secret]);
  const trashed = await doc(t, null, 'w9-old.pdf');
  await q('UPDATE field_documents SET archived_at=NOW() WHERE id=?', [trashed]);
  const office = await memberWith(app, t, ['books.view', 'books.edit', 'money.view'], 'v99-office@example.com');
  const names = async (s) => (await vendors.documentChoices(s)).map((d) => d.name);
  assert.deepEqual(await names(office.scope), ['w9-team.pdf']);
  assert.deepEqual(await names(t.s), ['owner tax return 2025.pdf', 'w9-team.pdf'], 'the owner sees owner-only files, never Trash');
  const { id } = await vendors.createVendor(t.s, { name: 'Ace Electric', track_1099: '1' });
  await assert.rejects(vendors.updateVendor(office.scope, { id, w9_document_id: String(secret) }), /not in this project/);
  await assert.rejects(vendors.updateVendor(t.s, { id, w9_document_id: String(trashed) }), /in Trash/);
  assert.equal(Number((await one('SELECT w9_document_id FROM books_vendors WHERE id=?', [id])).w9_document_id), 0);
  await vendors.updateVendor(office.scope, { id, w9_document_id: String(team) });
  assert.equal((await vendors.getVendor(t.s, id)).vendor.w9_on_file, true);
  await q('UPDATE field_documents SET archived_at=NOW() WHERE id=?', [team]);
  const v = await vendors.getVendor(t.s, id);
  assert.deepEqual([v.vendor.w9_on_file, v.flags.map((f) => f.key)], [false, ['w9_missing']]);
  const sum = await form1099.summary(t.s, { year: 2026 });
  assert.deepEqual([sum.rows.find((r) => r.vendor_id === id).w9, sum.totals.missing_w9], [false, 1]);
  assert.deepEqual((await vendors.documentChoices(t.s, team)).map((d) => d.name), ['w9-team.pdf (in Trash)', 'owner tax return 2025.pdf']);
});
