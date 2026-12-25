// test/books-p5-vendor-receipt-pages.test.js — Books PR 5 Task 7: Vendors (list, add, one vendor, edit, archive; amounts
// only with money.view), Receipts (Check Camera, add from Documents, the card: Read with no AI key saves nothing, Confirm
// opens the new bill, Discard), the spec paths, and an assigned-only login limited to its jobs' receipts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

delete process.env.ANTHROPIC_API_KEY; // Read with AI must answer "not available" here, never call out
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const fstore = await import('../src/field/store.js');
const { makeBook, memberWith, newJob, assignedOnly } = await import('./books-p5-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const post = async (b, url, body) => { const r = await b.post(url, body); return { status: r.statusCode, vm: /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };
const doc = async (t, jobId, name) => Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,'application/pdf',1024,?,?,'team')", [t.workspaceId, t.projectId, jobId, name, 'b'.repeat(64), `fixture/${t.projectId}/${name}`])).insertId);

test('Vendors: list, add, one vendor with its bills, edit, archive; a role without money.view sees no amounts', async () => {
  const t = await makeBook('vp-vendors@example.com', { app });
  const job = await newJob(t);
  await fstore.addAp(t.s, { job_id: job.id, supplier: 'ABC Supply', amount: '120', invoice_date: '2026-03-01' });
  let r = await post(t.b, t.url('vendors'), { action: 'add-vendor', name: 'Roof Depot', terms_days: '15', coi_expires_on: '2026-01-31' });
  assert.equal(r.status, 200, r.body);
  const rd = r.vm.result.id;
  assert.equal(r.vm.redirect, `/books/vendor?project=${t.projectId}&id=${rd}&saved=add-vendor`);
  const list = await t.read('vendors');
  assert.deepEqual(list.extra.rows.map((v) => v.name), ['ABC Supply', 'Roof Depot']);
  assert.equal(list.extra.rows.find((v) => v.name === 'ABC Supply').open_cents, 12000);
  assert.ok(list.extra.rows.find((v) => v.name === 'Roof Depot').flags.some((f) => f.key === 'coi_expired'));
  const abc = list.extra.rows.find((v) => v.name === 'ABC Supply').id;
  const one1 = await t.read('vendor', `&id=${abc}`);
  assert.deepEqual([one1.extra.vendor.name, one1.extra.bills.length, one1.extra.open_cents], ['ABC Supply', 1, 12000]);
  r = await post(t.b, `/books/vendor?format=json&project=${t.projectId}&id=${rd}`, { action: 'update-vendor', terms_days: '45', email: 'orders@roofdepot.example' });
  assert.equal(r.status, 200, r.body);
  assert.equal(Number((await one('SELECT terms_days FROM books_vendors WHERE id=?', [rd])).terms_days), 45);
  r = await post(t.b, `/books/vendor?format=json&project=${t.projectId}&id=${rd}`, { action: 'archive-vendor', archived: '1' });
  assert.equal(r.status, 200, r.body);
  for (const url of [`/books/vendors?project=${t.projectId}`, `/books/vendor?project=${t.projectId}&id=${abc}`]) {
    const html = await t.b.get(url);
    assert.equal(html.statusCode, 200, url);
    assert.doesNotMatch(html.body, /This tool hit an error/, url);
  }
  const reader = await memberWith(app, t, ['books.view'], 'vp-reader@example.com');
  const seen = (await reader.b.get(`/books/vendors?format=json&project=${t.projectId}`)).json();
  assert.equal(seen.extra.rows.find((v) => v.name === 'ABC Supply').open_cents, null, 'amounts hidden');
  assert.ok(!seen.tables[0].columns.some((c) => /\$/.test(c.label)), 'no $ columns');
  assert.equal((await post(reader.b, `/books/vendors?format=json&project=${t.projectId}`, { action: 'add-vendor', name: 'X' })).status, 403, 'books.edit needed');
});

test('Receipts: Check Camera, add from Documents, Read without an AI key saves nothing, Confirm opens the new bill, Discard', async () => {
  const t = await makeBook('vp-receipts@example.com', { app });
  const job = await newJob(t);
  const d1 = await doc(t, job.id, 'lumber.pdf');
  const d2 = await doc(t, null, 'junk.pdf');
  let r = await post(t.b, t.url('receipts'), { action: 'collect' });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual((await t.read('receipts')).extra.documents.map((d) => d.id).sort((a, b) => a - b), [d1, d2]);
  r = await post(t.b, t.url('receipts'), { action: 'add-document', document_id: String(d1) });
  const rc = r.vm.result.id;
  assert.equal(r.vm.redirect, `/books/receipt?project=${t.projectId}&id=${rc}&saved=add-document`);
  const rc2 = (await post(t.b, t.url('receipts'), { action: 'add-document', document_id: String(d2) })).vm.result.id;
  const card = await t.read('receipt', `&id=${rc}`);
  assert.deepEqual([card.extra.receipt.status, card.extra.receipt.source, card.extra.jobs.some((j) => j.id === Number(job.id))], ['new', 'document', true]);
  r = await post(t.b, `/books/receipt?format=json&project=${t.projectId}&id=${rc}`, { action: 'read' });
  assert.equal(r.status, 409, 'a document is typed by hand');
  r = await post(t.b, `/books/receipt?format=json&project=${t.projectId}&id=${rc}`, { action: 'confirm', supplier: 'Sample Lumber', receipt_on: '2026-03-04', amount: '310.00', account_id: String(await t.acct('5000')) });
  assert.equal(r.status, 200, r.body);
  assert.match(r.vm.redirect, new RegExp(`^/books/bill\\?project=${t.projectId}&kind=ap&id=${r.vm.result.linked_id}`));
  assert.equal(Number((await one('SELECT receipt_id FROM field_ap WHERE id=?', [r.vm.result.linked_id])).receipt_id), rc);
  r = await post(t.b, `/books/receipt?format=json&project=${t.projectId}&id=${rc2}`, { action: 'discard' });
  assert.equal(r.status, 200, r.body);
  const all = await t.read('receipts', '&status=all');
  assert.deepEqual(Object.fromEntries(Object.entries(all.extra.counts).filter(([, n]) => n)), { linked: 1, discarded: 1 });
  for (const path of ['receipts', `receipt?id=${rc}`]) {
    const html = await t.b.get(`/books/${path}${path.includes('?') ? '&' : '?'}project=${t.projectId}`);
    assert.equal(html.statusCode, 200, path);
    assert.doesNotMatch(html.body, /This tool hit an error/, path);
  }
  // Read with AI on a Camera photo and no key: 409 that says what is missing; nothing saved.
  await q('INSERT INTO books_receipts (workspace_id, project_id, photo_id, document_id, job_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 987654, 0, job.id]);
  const photoReceipt = Number((await one('SELECT id FROM books_receipts WHERE photo_id=987654')).id);
  r = await post(t.b, `/books/receipt?format=json&project=${t.projectId}&id=${photoReceipt}`, { action: 'read' });
  assert.ok([404, 409].includes(r.status), r.body);
  assert.equal((await one('SELECT status FROM books_receipts WHERE id=?', [photoReceipt])).status, 'new');
});

test('spec paths redirect; money.view is required for receipts; an assigned-only login sees its jobs\' receipts only', async () => {
  const t = await makeBook('vp-paths@example.com', { app });
  for (const [path, to] of [['/books/vendors/12', `/books/vendor?project=${t.projectId}&id=12`], ['/books/receipts/34', `/books/receipt?project=${t.projectId}&id=34`]]) {
    const res = await t.b.get(`${path}?project=${t.projectId}`);
    assert.equal(res.statusCode, 302, path);
    assert.equal(res.headers.location, to, path);
  }
  const noMoney = await memberWith(app, t, ['books.view', 'books.edit'], 'vp-nomoney@example.com');
  assert.equal((await noMoney.b.get(`/books/receipts?format=json&project=${t.projectId}`)).statusCode, 403);
  const mine = await newJob(t, 'Mine'); const theirs = await newJob(t, 'Theirs');
  const a = (await post(t.b, t.url('receipts'), { action: 'add-document', document_id: String(await doc(t, mine.id, 'mine.pdf')) })).vm.result.id;
  const b = (await post(t.b, t.url('receipts'), { action: 'add-document', document_id: String(await doc(t, theirs.id, 'theirs.pdf')) })).vm.result.id;
  const lead = await assignedOnly(app, t, mine.id, 'vp-lead@example.com');
  const seen = (await lead.b.get(`/books/receipts?format=json&project=${t.projectId}`)).json();
  assert.deepEqual(seen.extra.rows.map((x) => x.id), [a]);
  assert.equal((await lead.b.get(`/books/receipt?format=json&project=${t.projectId}&id=${b}`)).statusCode, 404);
});

// Live defect 2026-10-12 (project 2, vendor 1): an imported company expense with no amount counted as a bill and added
// $0 to Open with no warning. The vendor now says how many bills have no amount, and the cell says "missing".
test('Vendor: a bill with no amount is flagged, not silently dropped from Open', async () => {
  const t = await makeBook('vp-unpriced@example.com', { app });
  const { insertCompanyExpense } = fstore;
  const { tx } = await import('../src/crm/store.js');
  await tx((db) => insertCompanyExpense(db, t.s, { supplier: 'Jose Valle', amount: '50.00', invoice_date: '2026-05-01' }));
  await tx((db) => insertCompanyExpense(db, t.s, { supplier: 'Jose Valle', amount: '', invoice_date: '2026-05-20', invoice_no: 'Check 2856', source: 'import' }));
  const vid = Number((await one('SELECT id FROM books_vendors WHERE project_id=? AND name=?', [t.projectId, 'Jose Valle'])).id);
  const r = await t.b.get(`/books/vendor?format=json&project=${t.projectId}&id=${vid}`);
  assert.equal(r.statusCode, 200, r.body);
  const vm = r.json();
  assert.equal(vm.extra.unpriced_count, 1);
  assert.ok(vm.extra.flags.some((f) => f.key === 'bill_missing_amount' && /1 bill has no amount/.test(f.label)), JSON.stringify(vm.extra.flags));
  const row = vm.tables[0].rows.find((x) => /Check 2856/.test(x.what));
  assert.equal(row.amount, 'missing');
  const html = await t.b.get(`/books/vendor?project=${t.projectId}&id=${vid}`);
  assert.match(html.body, /1 bill has no amount/);
});
