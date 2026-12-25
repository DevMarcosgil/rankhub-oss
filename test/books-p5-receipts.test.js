// test/books-p5-receipts.test.js — Books PR 5 Task 5 (spec Tests row "receipts: {state:'needs'} saves nothing; Confirm
// creates and links exactly one bill"): the inbox from Camera photos tagged Receipt and from Documents, the metered AI
// read-back (thumbnail only, nothing saved without a reply), Confirm (one bill, linked, paid on the receipt date unless
// unticked), Discard, and an assigned-only login limited to its jobs' receipts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const photos = await import('../src/field/photos.js');
const photoAi = await import('../src/field/photo-ai.js');
const { ClaudeError } = await import('../src/integrations/claude.js');
const receipts = await import('../src/books/receipts.js');
const payables = await import('../src/books/payables.js');
const { makeBook, newJob, rows, count, assignedOnly, balanced } = await import('./books-p5-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
async function receiptPhoto(t, job) {
  const p = await photos.insertPhoto(t.s, { client_uuid: randomUUID(), job_id: job ? job.id : null, stage: 'other', thumb: JPEG, taken_at: '2026-03-04T15:00:00Z' });
  const tag = await photos.upsertTag(t.s, { name: 'Receipt' });
  await photos.tagPhotos(t.s, { ids: [p.id], tag_ids: [tag.id] });
  return p;
}
const doc = async (t, jobId, name = 'receipt.pdf') => Number((await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key, access) VALUES (?,?,?,?,'application/pdf',1024,?,?,'team')", [t.workspaceId, t.projectId, jobId, name, 'a'.repeat(64), `fixture/${t.projectId}/${name}`])).insertId);
const deps = (reply) => ({
  store: { readPhoto: async (s, id) => ({ id, job_id: null, stage: 'other' }), readThumb: async () => ({ buffer: JPEG, mime: 'image/jpeg' }) },
  client: { messages: async () => { if (reply instanceof Error) throw reply; return { content: [{ type: 'tool_use', name: 'receipt', input: reply }], text: '', usage: { input: 10, output: 5 }, model: 'test' }; } },
});
const bills = async (t) => (await count('SELECT COUNT(*) AS n FROM field_ap WHERE project_id=?', [t.projectId])) + (await count('SELECT COUNT(*) AS n FROM field_company_expenses WHERE project_id=?', [t.projectId]));

test('Check Camera adds each photo tagged Receipt once; a document adds by id; another book\'s document is refused', async () => {
  const t = await makeBook('rc-inbox@example.com');
  const job = await newJob(t);
  await receiptPhoto(t, job);
  assert.deepEqual(await receipts.collectFromPhotos(t.s), { added: 1 });
  assert.deepEqual(await receipts.collectFromPhotos(t.s), { added: 0 }, 'once per photo');
  const d = await doc(t, job.id);
  const a = await receipts.addFromDocument(t.s, { document_id: d });
  assert.deepEqual(await receipts.addFromDocument(t.s, { document_id: d }), a, 'once per document');
  const other = await makeBook('rc-inbox-other@example.com');
  await assert.rejects(receipts.addFromDocument(other.s, { document_id: d }), /Document not found/);
  const list = await receipts.listReceipts(t.s, { status: 'open' });
  assert.deepEqual([list.rows.length, list.counts.new], [2, 2]);
});

test('Read: {state:"needs"} saves nothing; a reply fills the card; lossy figures are refused, never rounded; documents are typed by hand', async () => {
  const t = await makeBook('rc-read@example.com');
  const job = await newJob(t);
  await receiptPhoto(t, job);
  await receipts.collectFromPhotos(t.s);
  const r = (await receipts.listReceipts(t.s, {})).rows[0];
  const needs = await receipts.readReceipt(t.s, { id: r.id }, { deps: deps(new ClaudeError('Claude is not configured (ANTHROPIC_API_KEY).', { code: 'needs_credentials' })) });
  assert.equal(needs.state, 'needs');
  const after = await one('SELECT status, ai_json, amount_cents FROM books_receipts WHERE id=?', [r.id]);
  assert.deepEqual([after.status, after.ai_json, after.amount_cents], ['new', null, null], 'nothing saved');
  assert.equal(await bills(t), 0);
  const read = await receipts.readReceipt(t.s, { id: r.id }, { deps: deps({ vendor: 'Sample Hardware', date: '2026-03-04', total: '$84.12', method: 'card', tax: '4.76' }) });
  assert.deepEqual(read.fields, { vendor: 'Sample Hardware', date: '2026-03-04', total_cents: 8412, method: 'card', tax_cents: 476 });
  const row = await one('SELECT status, vendor_text, amount_cents, tax_cents, method FROM books_receipts WHERE id=?', [r.id]);
  assert.deepEqual([row.status, row.vendor_text, Number(row.amount_cents), Number(row.tax_cents), row.method], ['proposed', 'Sample Hardware', 8412, 476, 'card']);
  assert.equal(await bills(t), 0, 'a read never creates a bill');
  assert.deepEqual(photoAi.cleanReceipt({ vendor: 'X', date: '2026-02-30', total: '84.123', method: 'crypto', tax: 'n/a' }), { vendor: 'X', date: '', total_cents: null, method: '', tax_cents: null });
  const d = await receipts.addFromDocument(t.s, { document_id: await doc(t, job.id) });
  await assert.rejects(receipts.readReceipt(t.s, { id: d.id }, { deps: deps({}) }), /Camera photos/);
});

test('Confirm creates and links exactly one bill; twice is 409; paid on the receipt date unless unticked (review focus 4)', async () => {
  const t = await makeBook('rc-confirm@example.com');
  const job = await newJob(t);
  await receiptPhoto(t, job);
  await receipts.collectFromPhotos(t.s);
  const r = (await receipts.listReceipts(t.s, {})).rows[0];
  await receipts.readReceipt(t.s, { id: r.id }, { deps: deps({ vendor: 'Sample Hardware', date: '2026-03-04', total: '84.12', method: 'card', tax: '' }) });
  const c = await receipts.confirmReceipt(t.s, { id: r.id, account_id: await t.acct('5000'), paid_bank_account_id: String(await t.acct('2100')) });
  assert.deepEqual([c.linked_kind, c.paid], ['ap', true]);
  const ap = await one('SELECT * FROM field_ap WHERE id=?', [c.linked_id]);
  assert.deepEqual([Number(ap.job_id), ap.supplier, Number(ap.amount_cents), Number(ap.receipt_id), new Date(ap.paid_at).toISOString().slice(0, 10), ap.paid_method], [Number(job.id), 'Sample Hardware', 8412, r.id, '2026-03-04', 'card']);
  assert.deepEqual(await rows(t.projectId, 'bill_payment', ap.id), [['2000', 8412, 0, 'accrual'], ['5000', 8412, 0, 'cash'], ['2100', 0, 8412, 'both']]);
  await assert.rejects(receipts.confirmReceipt(t.s, { id: r.id }), /already confirmed/);
  assert.equal(await bills(t), 1, 'exactly one bill');
  const linked = await one('SELECT status, linked_kind, linked_id FROM books_receipts WHERE id=?', [r.id]);
  assert.deepEqual([linked.status, linked.linked_kind, Number(linked.linked_id)], ['linked', 'ap', Number(ap.id)]);

  // A document receipt with no job: a company expense, typed by hand, paid on entry ([both]).
  const d = await receipts.addFromDocument(t.s, { document_id: await doc(t, null, 'office.pdf') });
  const ce = await receipts.confirmReceipt(t.s, { id: d.id, supplier: 'Office Co', receipt_on: '2026-03-06', amount: '12.50', paid_method: 'cash' });
  assert.equal(ce.linked_kind, 'expense');
  assert.deepEqual(await rows(t.projectId, 'expense', ce.linked_id), [['6999', 1250, 0, 'both'], ['1000', 0, 1250, 'both']]);

  // Approval on: a receipt confirmed as paid is money spent (no approval); unticked, the bill waits and stays unpaid.
  await payables.savePolicy(t.s, { bill_approval_on: '1', bill_approval_min: '0' });
  const d2 = await receipts.addFromDocument(t.s, { document_id: await doc(t, job.id, 'on-account.pdf') });
  const owed = await receipts.confirmReceipt(t.s, { id: d2.id, supplier: 'Sample Hardware', receipt_on: '2026-03-07', amount: '40', paid: '0' });
  const owedRow = await one('SELECT approval, paid_at FROM field_ap WHERE id=?', [owed.linked_id]);
  assert.deepEqual([owed.paid, owedRow.approval, owedRow.paid_at], [false, 'pending', null]);
  await balanced(t.projectId);
});

test('Discard; a discarded receipt cannot be confirmed; an assigned-only login sees and confirms its jobs\' receipts only', async () => {
  const t = await makeBook('rc-scope@example.com');
  const mine = await newJob(t, 'Mine'); const theirs = await newJob(t, 'Theirs');
  const a = await receipts.addFromDocument(t.s, { document_id: await doc(t, mine.id, 'a.pdf') });
  const b = await receipts.addFromDocument(t.s, { document_id: await doc(t, theirs.id, 'b.pdf') });
  const c = await receipts.addFromDocument(t.s, { document_id: await doc(t, null, 'c.pdf') });
  await receipts.discardReceipt(t.s, { id: c.id });
  await assert.rejects(receipts.confirmReceipt(t.s, { id: c.id, supplier: 'X', amount: '1' }), /discarded/);
  const lead = await assignedOnly(null, t, mine.id, 'rc-lead@example.com');
  assert.deepEqual((await receipts.listReceipts(lead.scope, { status: 'all' })).rows.map((r) => r.id), [a.id]);
  await assert.rejects(receipts.confirmReceipt(lead.scope, { id: b.id, supplier: 'X', amount: '1' }), /Receipt not found/);
  await assert.rejects(receipts.addFromDocument(lead.scope, { document_id: await doc(t, null, 'd.pdf') }), /Document not found/);
  const ok1 = await receipts.confirmReceipt(lead.scope, { id: a.id, supplier: 'Sample Hardware', receipt_on: '2026-03-08', amount: '20' });
  assert.equal(ok1.linked_kind, 'ap');
  await assert.rejects(receipts.confirmReceipt(lead.scope, { id: a.id, supplier: 'X', amount: '1', job_id: String(theirs.id) }), /already confirmed|Job not found/);
});
