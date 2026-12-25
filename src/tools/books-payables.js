// src/tools/books-payables.js — Books PR 5 pages (spec "Routes and screens" /books/bills/:id, /books/vendors, /books/receipts):
// one Bill (this task) and, from Task 7, Vendors, one Vendor, Receipts and one Receipt. Accounts Payable itself is
// serveOpenItems in src/tools/books.js. Every page needs books.view; the bill and receipt pages need money.view (each
// row is an amount); vendors show amounts only with money.view (moneyGate). Writes name their permission:
//   money.edit   Mark paid / refunded / not paid, change a bill's due date or account, Confirm a receipt
//   books.edit   approve / reject (plus the approver rule in src/books/payables.js), vendors, the receipt inbox
//   books.close  reopen a rejected bill
// Nothing here pays anyone: Mark paid records a payment made outside RankHub.
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as charts from '../books/charts.js';
import * as fstore from '../field/store.js';
import { gate, perform, moneyGate } from './books.js';
import * as payables from '../books/payables.js';
import * as bills from '../books/bills.js';
import * as vendors from '../books/vendors.js';
import * as receipts from '../books/receipts.js';
import { fail } from '../crm/store.js';

export const head = (pid, active) => ({ title: 'Payables', tabs: [['payables', 'Bills'], ['vendors', 'Vendors'], ['receipts', 'Receipts']].map(([slug, label]) => ({ label, href: `/books/${slug}?project=${pid}`, active: slug === active })), actions: [] });
export async function payGate(ctx, what, { money = true } = {}) {
  const g = await gate(ctx, what);
  if (g.vm) return g;
  if (money && !g.perms.money_view) return { vm: team.denied('money.view', what) };
  return g;
}
const $ = (c) => (c == null ? '' : `$${charts.dollars(c)}`);
// A one-record page read with no id has nothing picked yet; a POST still goes through perform() and the record checks.
const noId = (ctx) => ctx.req.method !== 'POST' && (ctx.req.query.id == null || ctx.req.query.id === '');
// Books PR 6a: the last 4 digits of a vendor's tax ID are shown to whoever may type them (books.edit) or export them
// (books.close); everyone else sees that one is on file.
const tinFor = (v, perms) => (perms.books_edit || perms.books_close ? v.tax_id_last4 : v.tax_id_last4 ? 'on file' : '');

registerTool('books/bill', async (ctx) => {
  const g = await payGate(ctx, 'A bill');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  // No id is a page with nothing picked yet (as on the account register): 200 and where to pick one. A bad id stays 400/404.
  if (noId(ctx)) return { state: 'empty', message: 'Pick a bill: open one from Payables.', extra: { links: [{ label: 'Bills', href: `/books/payables?project=${s.projectId}` }] } };
  const qy = ctx.req.query;
  const kind = bills.kindOfParam(qy.kind);
  const id = /^\d{1,18}$/.test(String(qy.id || '')) ? Number(qy.id) : 0;
  const here = `/books/bill?project=${s.projectId}&kind=${kind}&id=${id}`;
  const outcome = await perform(ctx, perms, {
    'approve-bill': { perm: 'books.edit', run: (b) => payables.decide(s, { bill_kind: kind, id: b.id, decision: 'approved', note: b.note }), done: 'Approval recorded.' },
    'reject-bill': { perm: 'books.edit', run: (b) => payables.decide(s, { bill_kind: kind, id: b.id, decision: 'rejected', note: b.note }), done: 'Bill rejected.' },
    'reopen-bill': { perm: 'books.close', run: (b) => payables.reopen(s, { bill_kind: kind, id: b.id }), done: 'Back to waiting for approval.' },
    'mark-paid': { perm: 'money.edit', run: (b) => (kind === 'ap' ? fstore.markApPaid(s, b) : fstore.markExpensePaid(s, b)), done: 'Marked paid.' },
    'mark-unpaid': { perm: 'money.edit', run: (b) => (kind === 'ap' ? fstore.markApPaid(s, { ...b, unpaid: '1' }) : fstore.markExpensePaid(s, { ...b, unpaid: '1' })), done: 'Marked not paid.' },
    'update-bill': { perm: 'money.edit', run: (b) => bills.updateBill(s, { ...b, kind }), done: 'Saved. Books re-posted the bill.' },
  }, here);
  let d;
  try { d = await bills.billDetail(s, { kind, id }); } catch (e) { if (!e.crm) throw e; return { state: 'empty', statusCode: e.statusCode, message: e.message }; }
  const [accounts, banks] = await Promise.all([bills.expenseAccounts(s), bills.bankAccounts(s)]);
  const b = d.bill;
  return {
    state: 'ok', view: 'books-bill', head: head(s.projectId, 'payables'), ...outcome,
    kpis: [{ label: 'Amount', value: $(b.amount_cents) }, { label: 'Paid', value: b.paid_at ? $(b.paid_cents ?? b.amount_cents) : '—' }, { label: 'Balance', value: $(b.balance_cents) }, { label: 'Due', value: b.due_date || '—' }, { label: 'Approval', value: b.approval }],
    extra: { perms, pid: s.projectId, kind, today: new Date().toISOString().slice(0, 10), ...d, accounts: accounts.map((a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` })), banks: banks.map((a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` })) },
  };
}, { cost: 'local' });

const idParam = (v) => (/^\d{1,18}$/.test(String(v || '')) ? Number(v) : 0);
const today = () => new Date().toISOString().slice(0, 10);

registerTool('books/vendors', async (ctx) => {
  const g = await payGate(ctx, 'Vendors', { money: false });
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const qy = ctx.req.query;
  const outcome = await perform(ctx, perms, {
    'add-vendor': { perm: 'books.edit', run: (b) => vendors.createVendor(s, b), done: 'Vendor added.', to: (r) => `/books/vendor?project=${s.projectId}&id=${r.id}` },
  }, `/books/vendors?project=${s.projectId}`);
  const archived = /^(1|true|on|yes)$/i.test(String(qy.archived || '')) ? '1' : '';
  const search = String(qy.search || '').slice(0, 80);
  const list = await vendors.listVendors(s, { search, archived, asOf: today() });
  const accounts = await bills.expenseAccounts(s);
  return moneyGate({
    state: 'ok', view: 'books-vendors', head: head(s.projectId, 'vendors'), ...outcome,
    kpis: [{ label: 'Vendors', value: list.rows.length }, { label: 'Paperwork flags', value: list.rows.filter((v) => v.flags.length).length }],
    tables: [{
      title: archived ? 'Archived vendors' : 'Vendors',
      columns: [{ key: 'name', label: 'Vendor', link: 'href' }, { key: 'terms', label: 'Terms' }, { key: 'bills', label: 'Bills' }, { key: 'ten99', label: '1099' }, { key: 'open', label: 'Open $', align: 'right' }, { key: 'paid_ytd', label: 'Paid this year $', align: 'right' }, { key: 'flags', label: 'Flags' }],
      rows: list.rows.map((v) => ({ href: `/books/vendor?project=${s.projectId}&id=${v.id}`, name: v.name, terms: `${v.terms_days} days`, bills: v.bills, ten99: v.track_1099 ? 'Yes' : '', open: v.open_cents == null ? '' : charts.dollars(v.open_cents), paid_ytd: v.paid_ytd_cents == null ? '' : charts.dollars(v.paid_ytd_cents), flags: v.flags.map((f) => f.label).join('; ') })),
    }],
    extra: { perms, pid: s.projectId, rows: list.rows.map((v) => ({ ...v, tax_id_last4: tinFor(v, perms) })), restricted: list.restricted, search, archived, accounts: accounts.map((a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` })) },
  }, perms);
}, { cost: 'local' });

registerTool('books/vendor', async (ctx) => {
  const g = await payGate(ctx, 'A vendor', { money: false });
  if (g.vm) return g.vm;
  const { s, perms } = g;
  if (noId(ctx)) return { state: 'empty', message: 'Pick a vendor: open one from Vendors.', extra: { links: [{ label: 'Vendors', href: `/books/vendors?project=${s.projectId}` }] } };
  const id = idParam(ctx.req.query.id);
  const here = `/books/vendor?project=${s.projectId}&id=${id}`;
  const outcome = await perform(ctx, perms, {
    'update-vendor': { perm: 'books.edit', run: (b) => vendors.updateVendor(s, { ...b, id }), done: 'Saved.' },
    'archive-vendor': { perm: 'books.edit', run: (b) => vendors.setArchived(s, { id, archived: b.archived }), done: 'Saved.' },
  }, here);
  let d;
  try { d = await vendors.getVendor(s, id, { asOf: today() }); } catch (e) { if (!e.crm) throw e; return { state: 'empty', statusCode: e.statusCode, message: e.message }; }
  d.vendor.tax_id_last4 = tinFor(d.vendor, perms);
  const documents = perms.books_edit ? await vendors.documentChoices(s, d.vendor.w9_document_id) : [];
  const accounts = await bills.expenseAccounts(s);
  return moneyGate({
    state: 'ok', view: 'books-vendor', head: head(s.projectId, 'vendors'), ...outcome,
    kpis: [{ label: 'Bills', value: d.bills.length }, ...(d.open_cents == null ? [] : [{ label: 'Open', value: $(d.open_cents) }, { label: 'Paid this year', value: $(d.paid_ytd_cents) }])],
    tables: [{
      title: 'Bills',
      columns: [{ key: 'what', label: 'Bill', link: 'href' }, { key: 'job_code', label: 'Job' }, { key: 'invoice_date', label: 'Date' }, { key: 'due_date', label: 'Due' }, { key: 'approval', label: 'Approval' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'paid', label: 'Paid' }],
      rows: d.bills.map((b) => ({ href: `/books/bill?project=${s.projectId}&kind=${b.bill_kind}&id=${b.id}`, what: `${b.kind === 'credit' ? 'Credit' : b.bill_kind === 'ap' ? 'Job bill' : 'Expense'} ${b.invoice_no || `#${b.id}`}`, job_code: b.job_code, invoice_date: b.invoice_date || '', due_date: b.due_date || '', approval: b.approval, amount: b.amount_cents == null ? 'missing' : charts.dollars(b.amount_cents), paid: b.paid_at || '' })),
    }],
    extra: { perms, pid: s.projectId, ...d, documents, accounts: accounts.map((a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` })) },
  }, perms);
}, { cost: 'local' });

const RECEIPT_STATUSES = ['open', 'new', 'proposed', 'linked', 'discarded', 'all'];
registerTool('books/receipts', async (ctx) => {
  const g = await payGate(ctx, 'Receipts');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const outcome = await perform(ctx, perms, {
    collect: { perm: 'books.edit', run: () => receipts.collectFromPhotos(s), done: 'Checked Camera for photos tagged Receipt.' },
    'add-document': { perm: 'books.edit', run: (b) => receipts.addFromDocument(s, b), done: 'Receipt added.', to: (r) => `/books/receipt?project=${s.projectId}&id=${r.id}` },
  }, `/books/receipts?project=${s.projectId}`);
  const status = RECEIPT_STATUSES.includes(ctx.req.query.status) ? ctx.req.query.status : 'open';
  const list = await receipts.listReceipts(s, { status });
  return {
    state: 'ok', view: 'books-receipts', head: head(s.projectId, 'receipts'), ...outcome,
    kpis: [{ label: 'To confirm', value: list.counts.new + list.counts.proposed }, { label: 'Confirmed', value: list.counts.linked }, { label: 'Discarded', value: list.counts.discarded }],
    tables: [{
      title: 'Receipts',
      columns: [{ key: 'what', label: 'Receipt', link: 'href' }, { key: 'source', label: 'From' }, { key: 'job_code', label: 'Job' }, { key: 'vendor_text', label: 'Vendor' }, { key: 'receipt_on', label: 'Date' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'status', label: 'Status' }],
      rows: list.rows.map((r) => ({ href: `/books/receipt?project=${s.projectId}&id=${r.id}`, what: `#${r.id} ${r.source_name}`.trim(), source: r.source === 'photo' ? 'Camera' : 'Documents', job_code: r.job_code, vendor_text: r.vendor_text, receipt_on: r.receipt_on || '', amount: r.amount_cents == null ? '' : charts.dollars(r.amount_cents), status: r.status })),
    }],
    extra: { perms, pid: s.projectId, status, rows: list.rows, counts: list.counts, documents: await receipts.recentDocuments(s) },
  };
}, { cost: 'local' });

registerTool('books/receipt', async (ctx) => {
  const g = await payGate(ctx, 'A receipt');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  if (noId(ctx)) return { state: 'empty', message: 'Pick a receipt: open one from Receipts.', extra: { links: [{ label: 'Receipts', href: `/books/receipts?project=${s.projectId}` }] } };
  const id = idParam(ctx.req.query.id);
  const here = `/books/receipt?project=${s.projectId}&id=${id}`;
  const outcome = await perform(ctx, perms, {
    // A needs-state (no key, no prices, no Run) is not a failure of the receipt: it saves nothing and says what is missing.
    read: { perm: 'books.edit', run: async () => { const r = await receipts.readReceipt(s, { id }); if (r.state === 'needs') fail(409, `Read with AI is not available yet: ${r.message || 'AI is not set up'}. Nothing was saved; type the figures by hand.`); return r; }, done: 'Read. Check every figure, then Confirm.' },
    confirm: { perm: 'money.edit', run: (b) => receipts.confirmReceipt(s, { ...b, id, paid: /^(1|on|true)$/i.test(String(b.on_account || '')) ? '0' : '1' }), done: 'Confirmed: the bill is on Accounts Payable.', to: (r) => `/books/bill?project=${s.projectId}&kind=${r.linked_kind}&id=${r.linked_id}` },
    discard: { perm: 'books.edit', run: () => receipts.discardReceipt(s, { id }), done: 'Discarded.' },
  }, here);
  let r;
  try { r = await receipts.getReceipt(s, id); } catch (e) { if (!e.crm) throw e; return { state: 'empty', statusCode: e.statusCode, message: e.message }; }
  const [jobs, accounts, banks] = await Promise.all([receipts.jobChoices(s), bills.expenseAccounts(s), bills.bankAccounts(s)]);
  return {
    state: 'ok', view: 'books-receipt', head: head(s.projectId, 'receipts'), ...outcome,
    extra: { perms, pid: s.projectId, receipt: r, jobs, methods: payables.METHODS, accounts: accounts.map((a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` })), banks: banks.map((a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` })) },
  };
}, { cost: 'local' });
