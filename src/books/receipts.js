// src/books/receipts.js — Books PR 5 receipts (spec "Receipts"). A Camera photo tagged Receipt (Check Camera) or a
// Documents file (Add from Documents) becomes a `new` receipt. Read sends the photo's thumbnail through the metered
// photo AI (src/field/photo-ai.js readReceipt): a reply fills the card (`proposed`); a missing key, price or Run answers
// { state: 'needs' } and nothing changes. Confirm creates exactly one bill in one transaction (a job bill when a job is
// picked, else a company expense), links it both ways (receipt_id, linked_kind/linked_id) and, by default, records it
// as paid on the receipt date: a receipt is money already spent. Nothing is saved to a bill before Confirm.
// An assigned-only login sees, reads and confirms receipts of its own jobs only.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { visibleJobIds, canSeeJob } from '../field/job-access.js';
import * as fstore from '../field/store.js';
import * as hooks from './hooks.js';
import * as payables from './payables.js';
import * as photoAi from '../field/photo-ai.js';
import * as aiRuns from '../field/photo-ai-runs.js';

export const STATUSES = ['new', 'proposed', 'linked', 'discarded'];
export const TAG_NAMES = ['receipt', 'receipts'];
const W = (s) => [s.workspaceId, s.projectId];
const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const dollarsText = (c) => (c == null ? '' : `${Math.floor(Number(c) / 100)}.${String(Number(c) % 100).padStart(2, '0')}`);
const truthy = (v) => /^(1|true|on|yes)$/i.test(String(v ?? ''));
const SELECT = `SELECT r.*, j.job_code, p.caption AS photo_caption, d.name AS document_name FROM books_receipts r
  LEFT JOIN field_jobs j ON j.id=r.job_id AND j.workspace_id=r.workspace_id
  LEFT JOIN field_photos p ON p.id=r.photo_id AND r.photo_id<>0 AND p.workspace_id=r.workspace_id
  LEFT JOIN field_documents d ON d.id=r.document_id AND r.document_id<>0 AND d.workspace_id=r.workspace_id`;
const out = (r) => {
  let ai = null;
  try { ai = r.ai_json ? JSON.parse(r.ai_json) : null; } catch { ai = null; }
  return {
    id: Number(r.id), photo_id: Number(r.photo_id) || null, document_id: Number(r.document_id) || null, job_id: r.job_id == null ? null : Number(r.job_id), job_code: r.job_code || '',
    source: Number(r.photo_id) ? 'photo' : 'document', source_name: r.photo_caption || r.document_name || '', vendor_text: r.vendor_text, receipt_on: day(r.receipt_on),
    amount_cents: r.amount_cents == null ? null : Number(r.amount_cents), tax_cents: r.tax_cents == null ? null : Number(r.tax_cents), method: r.method, status: r.status,
    linked_kind: r.linked_kind, linked_id: Number(r.linked_id) || null, ai, ai_read_at: r.ai_read_at, created_at: r.created_at,
  };
};
const visible = (ids, r) => !ids || (r.job_id != null && ids.has(Number(r.job_id)));

export async function collectFromPhotos(scope) {
  const r = await q(`INSERT IGNORE INTO books_receipts (workspace_id, project_id, photo_id, document_id, job_id, created_by)
    SELECT DISTINCT p.workspace_id, p.project_id, p.id, 0, p.job_id, ? FROM field_photos p
    JOIN field_photo_tags pt ON pt.photo_id=p.id JOIN field_tags tg ON tg.id=pt.tag_id AND tg.project_id=p.project_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL AND LOWER(tg.name) IN (${TAG_NAMES.map(() => '?').join(',')})`, [scope.userId ?? null, ...W(scope), ...TAG_NAMES]);
  const added = Number(r.affectedRows || 0);
  if (added) await tx((db) => activity(db, scope, 'books.receipt.collected', null, `${added} receipt photo${added === 1 ? '' : 's'} from Camera`));
  return { added };
}
export async function addFromDocument(scope, input) {
  const d = await one('SELECT id, job_id, name FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.document_id, 'Document'), ...W(scope)]);
  const ids = await visibleJobIds(scope);
  if (!d || !visible(ids, d)) fail(404, 'Document not found in this project');
  await q('INSERT IGNORE INTO books_receipts (workspace_id, project_id, photo_id, document_id, job_id, created_by) VALUES (?,?,0,?,?,?)', [...W(scope), d.id, d.job_id, scope.userId ?? null]);
  const r = await one('SELECT id FROM books_receipts WHERE project_id=? AND photo_id=0 AND document_id=?', [scope.projectId, d.id]);
  return { id: Number(r.id) };
}
export async function listReceipts(scope, { status = 'open' } = {}) {
  const ids = await visibleJobIds(scope);
  const want = status === 'all' ? STATUSES : status === 'open' || !STATUSES.includes(status) ? ['new', 'proposed'] : [status];
  const all = (await q(`${SELECT} WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.id DESC LIMIT 1000`, W(scope))).filter((r) => visible(ids, r));
  const counts = Object.fromEntries(STATUSES.map((s) => [s, all.filter((r) => r.status === s).length]));
  return { rows: all.filter((r) => want.includes(r.status)).map(out), counts };
}
export async function getReceipt(scope, id) {
  const r = await one(`${SELECT} WHERE r.id=? AND r.workspace_id=? AND r.project_id=?`, [idOf(id, 'Receipt'), ...W(scope)]);
  if (!r || !visible(await visibleJobIds(scope), r)) fail(404, 'Receipt not found');
  return out(r);
}
export async function readReceipt(scope, input, { deps } = {}) {
  const r = await getReceipt(scope, input.id);
  if (!r.photo_id) fail(409, 'Read with AI works on Camera photos. Type this receipt by hand.');
  if (!['new', 'proposed'].includes(r.status)) fail(409, `This receipt is ${r.status}`);
  const res = await aiRuns.runMetered(() => photoAi.readReceipt(scope, { photo_id: r.photo_id, deps }));
  if (res && res.state === 'needs') return res; // nothing written
  const f = res.fields;
  await q("UPDATE books_receipts SET vendor_text=?, receipt_on=?, amount_cents=?, tax_cents=?, method=?, ai_json=?, ai_read_at=NOW(3), status='proposed' WHERE id=? AND project_id=? AND status IN ('new','proposed')",
    [f.vendor, f.date || null, f.total_cents, f.tax_cents, f.method, JSON.stringify(f), r.id, scope.projectId]);
  await tx((db) => activity(db, scope, 'books.receipt.read', r.id, `receipt #${r.id} read by AI: ${f.vendor || 'no vendor'} ${f.total_cents == null ? 'no total' : dollarsText(f.total_cents)}`));
  return { state: 'ok', id: r.id, fields: f };
}
// input: supplier | vendor_id, receipt_on, amount (dollars), invoice_no, account_id, job_id (blank = the receipt's job;
// none = a company expense), paid ('0' = on account: a bill to pay later), paid_method, paid_bank_account_id.
export async function confirmReceipt(scope, input) {
  const ids = await visibleJobIds(scope);
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM books_receipts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id, 'Receipt'), ...W(scope)]);
    if (!r || !visible(ids, r)) fail(404, 'Receipt not found');
    if (r.status === 'linked') fail(409, `This receipt is already confirmed (${r.linked_kind === 'ap' ? 'job bill' : 'company expense'} #${r.linked_id})`);
    if (r.status === 'discarded') fail(409, 'This receipt was discarded');
    const jobId = input.job_id != null && String(input.job_id).trim() !== '' ? idOf(input.job_id, 'Job') : r.job_id == null ? null : Number(r.job_id);
    const paid = input.paid === undefined ? true : truthy(input.paid);
    const date = (input.receipt_on != null && String(input.receipt_on).trim() !== '' ? String(input.receipt_on).trim() : day(r.receipt_on)) || '';
    const bill = {
      supplier: input.supplier ?? r.vendor_text, vendor_id: input.vendor_id, invoice_no: input.invoice_no ?? '', invoice_date: date,
      amount: input.amount != null && String(input.amount).trim() !== '' ? input.amount : dollarsText(r.amount_cents), account_id: input.account_id, source: 'app',
    };
    const method = payables.methodOf(input.paid_method ?? r.method);
    let kind; let id; let note = ''; let isPaid = false;
    if (jobId) {
      if (!(await canSeeJob(scope, jobId))) fail(404, 'Job not found');
      const job = await fstore.lockJob(db, scope, jobId);
      id = Number((await fstore.insertAp(db, scope, job, bill, { receiptId: r.id, paidOnEntry: paid })).id);
      kind = 'ap';
      if (paid) {
        const row = await db.get('SELECT * FROM field_ap WHERE id=?', [id]);
        payables.requirePayable(row, 'That bill');
        const bank = await payables.paidBankOf(db, scope, input.paid_bank_account_id);
        const on = day(row.invoice_date) || new Date().toISOString().slice(0, 10);
        await db.run('UPDATE field_ap SET paid_at=?, paid_cents=amount_cents, paid_method=?, paid_bank_account_id=? WHERE id=?', [on, method, bank, id]);
        await hooks.billPaid(db, scope, id);
        await fstore.writeLog(db, scope, jobId, 'update_job', `A/P: ${row.supplier} paid ${fstore.money(row.amount_cents)} on ${on} (Books receipt #${r.id})`, { source: 'app' });
        isPaid = true;
      } else {
        const row = await db.get('SELECT approval FROM field_ap WHERE id=?', [id]);
        if (row.approval === 'pending') note = 'The bill is waiting for approval (Books › Accounts Payable).';
      }
    } else {
      if (ids) fail(404, 'Receipt not found'); // company expenses are not shown to an assigned-only login
      const made = await fstore.insertCompanyExpense(db, scope, { ...bill, paid_at: paid ? (date || new Date().toISOString().slice(0, 10)) : '', paid_method: paid ? method : '', paid_bank_account_id: paid ? input.paid_bank_account_id : '' }, { receiptId: r.id });
      id = Number(made.id); kind = 'expense'; isPaid = paid;
      if (!paid && (await db.get('SELECT approval FROM field_company_expenses WHERE id=?', [id])).approval === 'pending') note = 'The bill is waiting for approval (Books › Accounts Payable).';
    }
    const b = await db.get(kind === 'ap' ? 'SELECT supplier, invoice_date, amount_cents, job_id FROM field_ap WHERE id=?' : 'SELECT supplier, invoice_date, amount_cents, NULL AS job_id FROM field_company_expenses WHERE id=?', [id]); // company expenses have no job_id
    await db.run("UPDATE books_receipts SET status='linked', linked_kind=?, linked_id=?, job_id=?, vendor_text=?, receipt_on=?, amount_cents=?, method=?, confirmed_by=?, confirmed_at=NOW(3) WHERE id=?",
      [kind, id, kind === 'ap' ? b.job_id : null, b.supplier, b.invoice_date, b.amount_cents, method || '', scope.userId ?? null, r.id]);
    await activity(db, scope, 'books.receipt.confirmed', r.id, `receipt #${r.id} -> ${kind === 'ap' ? 'job bill' : 'company expense'} #${id}${isPaid ? ', paid' : ''}`);
    return { id: Number(r.id), linked_kind: kind, linked_id: id, paid: isPaid, note };
  });
}
export async function discardReceipt(scope, input) {
  const ids = await visibleJobIds(scope);
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM books_receipts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id, 'Receipt'), ...W(scope)]);
    if (!r || !visible(ids, r)) fail(404, 'Receipt not found');
    if (r.status === 'linked') fail(409, 'A confirmed receipt stays with its bill; remove the bill on its page instead');
    await db.run("UPDATE books_receipts SET status='discarded' WHERE id=?", [r.id]);
    await activity(db, scope, 'books.receipt.discarded', r.id, `receipt #${r.id} discarded`);
    return { id: Number(r.id), status: 'discarded' };
  });
}

// The receipt card's pickers: documents not yet in the inbox (latest 50) and open jobs (newest 200), both limited to
// what this login may see.
export async function recentDocuments(scope) {
  const ids = await visibleJobIds(scope);
  const list = await q(`SELECT d.id, d.name, d.job_id, j.job_code FROM field_documents d LEFT JOIN field_jobs j ON j.id=d.job_id AND j.workspace_id=d.workspace_id
    WHERE d.workspace_id=? AND d.project_id=? AND NOT EXISTS (SELECT 1 FROM books_receipts r WHERE r.project_id=d.project_id AND r.photo_id=0 AND r.document_id=d.id)
    ORDER BY d.id DESC LIMIT 50`, W(scope));
  return list.filter((d) => visible(ids, d)).map((d) => ({ id: Number(d.id), name: d.name, job_code: d.job_code || '' }));
}
export async function jobChoices(scope) {
  const ids = await visibleJobIds(scope);
  const list = await q(`SELECT j.id, j.job_code, c.name AS customer FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.deleted_at IS NULL AND j.archived_at IS NULL ORDER BY j.id DESC LIMIT 200`, W(scope));
  return list.filter((j) => !ids || ids.has(Number(j.id))).map((j) => ({ id: Number(j.id), job_code: j.job_code, customer: j.customer || '' }));
}
