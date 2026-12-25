// src/tools/books-qbo2.js — QuickBooks parity wave 2 pages (2026-12-15): Vendor Credits,
// Unbilled Charges, Saved Reports, Close Checklist, Payroll Liabilities, Owner Draws.
// Same gates as the rest of Books; same generic view as wave 1.
import { registerTool } from './registry.js';
import * as charts from '../books/charts.js';
import { perform } from './books.js';
import { payGate } from './books-payables.js';
import { noBook } from './books-planning.js';
import * as qbo2 from '../books/qbo2.js';
import * as bills from '../books/bills.js';

const $ = (c) => `$${charts.dollars(c)}`;
const TABS = [['vendor-credits', 'Vendor Credits'], ['unbilled', 'Unbilled Charges'], ['saved-reports', 'Saved Reports'], ['close-checklist', 'Close Checklist'], ['payroll-liabilities', 'Payroll Liabilities'], ['owner-draws', 'Owner Draws']];
const head = (pid, active) => ({ title: 'Money Workflows', tabs: TABS.map(([slug, label]) => ({ label, href: `/books/${slug}?project=${pid}`, active: slug === active })), actions: [] });

async function page(ctx, what, active, build) {
  const g = await payGate(ctx, what);
  if (g.vm) return g.vm;
  const { s, perms } = g;
  if (!(await charts.settingsRow(s))) return noBook(s.projectId);
  return build(s, perms);
}

registerTool('books/vendor-credits', async (ctx) => {
  return page(ctx, 'Vendor credits', 'vendor-credits', async (s, perms) => {
    const back = `/books/vendor-credits?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'create-credit': { perm: 'books.edit', run: (b) => qbo2.createVendorCredit(s, b), done: 'Vendor credit recorded as a credit-kind company expense. It posts to the ledger through the normal expense flow.' },
    }, back);
    const rows = await qbo2.listVendorCredits(s);
    const accounts = await bills.expenseAccounts(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'vendor-credits'), ...outcome,
      kpis: [{ label: 'Vendor credits', value: rows.length }, { label: 'Total credited', value: $(rows.reduce((a, r) => a + Number(r.amount_cents || 0), 0)) }],
      tables: [{ title: 'Vendor credits (money vendors owe you back)', columns: [{ key: 'id', label: '#' }, { key: 'date', label: 'Date' }, { key: 'supplier', label: 'Vendor' }, { key: 'invoice', label: 'Reference' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'paid', label: 'Applied/Paid' }],
        rows: rows.map((r) => ({ id: r.id, date: r.invoice_date || '', supplier: r.supplier || r.payee || '', invoice: r.invoice_no || '', amount: charts.dollars(r.amount_cents), paid: r.paid_at || '' })) }],
      extra: { perms, pid: s.projectId, note: 'A vendor credit is a company expense with kind "credit": enter it here and it flows through the same posting as every other expense.', forms: [
        { action: 'create-credit', title: 'New vendor credit', fields: [{ name: 'supplier', label: 'Vendor', required: 1 }, { name: 'amount', label: 'Credit amount $', required: 1 }, { name: 'invoice_date', label: 'Date', type: 'date' }, { name: 'invoice_no', label: 'Reference #' }, { name: 'account_id', label: `Offset account id (options: ${accounts.map((a) => `${a.id}=${a.number} ${a.name}`).slice(0, 12).join('; ')})` }] },
      ] },
    };
  });
}, { cost: 'local' });

registerTool('books/unbilled', async (ctx) => {
  return page(ctx, 'Unbilled charges', 'unbilled', async (s, perms) => {
    const back = `/books/unbilled?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'create-charge': { perm: 'books.edit', run: (b) => qbo2.createCharge(s, b), done: 'Charge saved as unbilled. Add it to an invoice when you are ready to bill it.' },
      'add-to-invoice': { perm: 'books.edit', run: (b) => qbo2.addChargesToInvoice(s, b), done: 'Invoice created in Sales with those charges as lines, and the charges are marked billed.' },
    }, back);
    const rows = await qbo2.listCharges(s, 'unbilled');
    const billed = await qbo2.listCharges(s, 'billed');
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'unbilled'), ...outcome,
      kpis: [{ label: 'Unbilled charges', value: rows.length }, { label: 'Unbilled total', value: $(rows.reduce((a, r) => a + Number(r.amount_cents || 0), 0)) }, { label: 'Billed charges', value: billed.length }],
      tables: [{ title: 'Unbilled charges (billable time and costs waiting for an invoice)', columns: [{ key: 'id', label: '#' }, { key: 'date', label: 'Date' }, { key: 'party', label: 'Customer' }, { key: 'desc', label: 'Description' }, { key: 'amount', label: 'Amount $', align: 'right' }],
        rows: rows.map((r) => ({ id: r.id, date: r.charge_date || '', party: r.party, desc: r.description, amount: charts.dollars(r.amount_cents) })) }],
      extra: { perms, pid: s.projectId, note: 'Charges on one invoice must all be for the same customer record, so give the customer id from Sales when you create the charge.', forms: [
        { action: 'create-charge', title: 'New billable charge', fields: [{ name: 'party', label: 'Customer name', required: 1 }, { name: 'contact_id', label: 'Customer id (from Sales)' }, { name: 'description', label: 'Description', required: 1 }, { name: 'amount', label: 'Amount $', required: 1 }, { name: 'charge_date', label: 'Date', type: 'date' }, { name: 'job_id', label: 'Job id (optional)' }] },
        { action: 'add-to-invoice', title: 'Add charges to a new invoice', fields: [{ name: 'ids', label: 'Charge ids (comma-separated)', required: 1 }] },
      ], list_ids: rows.map((r) => `#${r.id} ${r.party} ${charts.dollars(r.amount_cents)}`) },
    };
  });
}, { cost: 'local' });

registerTool('books/saved-reports', async (ctx) => {
  return page(ctx, 'Saved reports', 'saved-reports', async (s, perms) => {
    const back = `/books/saved-reports?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'save-report': { perm: 'books.edit', run: (b) => qbo2.saveReport(s, b), done: 'Report saved with those dates and basis. Run it any time from this page.' },
      'delete-report': { perm: 'books.edit', run: (b) => qbo2.deleteSavedReport(s, b), done: 'Saved report deleted.' },
    }, back);
    const rows = await qbo2.listSavedReports(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'saved-reports'), ...outcome,
      kpis: [{ label: 'Saved reports', value: rows.length }],
      tables: [{ title: 'Saved reports (name, report, dates, basis, run)', columns: [{ key: 'id', label: '#' }, { key: 'name', label: 'Name' }, { key: 'slug', label: 'Report' }, { key: 'params', label: 'Dates / basis' }, { key: 'run', label: 'Run' }],
        rows: rows.map((r) => ({ id: r.id, name: r.name, slug: r.report_slug, params: [r.params.from, r.params.to, r.params.basis].filter(Boolean).join(' · '), run: qbo2.reportHref(s, r) })) }],
      extra: { perms, pid: s.projectId, note: `Report slugs you can save: ${qbo2.REPORT_SLUGS.join(', ')}.`, forms: [
        { action: 'save-report', title: 'Save a report', fields: [{ name: 'name', label: 'Name', required: 1 }, { name: 'report_slug', label: 'Report slug', required: 1 }, { name: 'from', label: 'From', type: 'date' }, { name: 'to', label: 'To', type: 'date' }, { name: 'basis', label: 'Basis (cash or accrual)' }] },
        { action: 'delete-report', title: 'Delete a saved report', fields: [{ name: 'id', label: 'Saved report id', required: 1 }] },
      ], list_ids: rows.map((r) => `#${r.id} ${r.name} (${r.report_slug})`) },
    };
  });
}, { cost: 'local' });

registerTool('books/close-checklist', async (ctx) => {
  return page(ctx, 'Close checklist', 'close-checklist', async (s, perms) => {
    const c = await qbo2.closeChecklist(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'close-checklist'),
      kpis: [{ label: 'Steps done', value: `${c.done} of ${c.total}` }, { label: 'Closed through', value: c.closing_date || 'Not closed' }],
      tables: [{ title: 'Month-end close checklist (computed live from the ledger)', columns: [{ key: 'ok', label: 'Done' }, { key: 'label', label: 'Step' }, { key: 'detail', label: 'Detail' }, { key: 'href', label: 'Open' }],
        rows: c.steps.map((x) => ({ ok: x.ok ? 'Yes' : 'No', label: x.label, detail: x.detail, href: x.href })) }],
      extra: { perms, pid: s.projectId, note: 'Work the steps top to bottom, then set the closing date on Books > Close. The ledger refuses entries dated on or before the closing date.' },
    };
  });
}, { cost: 'local' });

registerTool('books/payroll-liabilities', async (ctx) => {
  return page(ctx, 'Payroll liabilities', 'payroll-liabilities', async (s, perms) => {
    const back = `/books/payroll-liabilities?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'record-deposit': { perm: 'books.edit', run: (b) => qbo2.recordTaxDeposit(s, b), done: 'Deposit recorded: the liability is paid down and the bank is credited in the ledger. The actual payment to the agency happens outside RankHub.' },
    }, back);
    const rows = await qbo2.listLiabilities(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'payroll-liabilities'), ...outcome,
      kpis: [{ label: 'Total liabilities owed', value: $(rows.reduce((a, r) => a + Math.max(0, r.balance_cents), 0)) }],
      tables: [{ title: 'Liability balances (from the ledger)', columns: [{ key: 'number', label: '#' }, { key: 'name', label: 'Account' }, { key: 'balance', label: 'Owed $', align: 'right' }],
        rows: rows.map((r) => ({ number: r.number, name: r.name, balance: charts.dollars(r.balance_cents) })) }],
      extra: { perms, pid: s.projectId, note: 'When you pay a tax agency outside RankHub, record the deposit here so the liability balance stays true.', forms: [
        { action: 'record-deposit', title: 'Record a tax deposit', fields: [{ name: 'account_id', label: `Liability account id (options: ${rows.map((r) => `${r.id}=${r.number} ${r.name}`).join('; ')})`, required: 1 }, { name: 'amount', label: 'Amount $', required: 1 }, { name: 'deposit_date', label: 'Date', type: 'date' }, { name: 'bank_account_id', label: 'Bank account id (blank = default bank)' }] },
      ] },
    };
  });
}, { cost: 'local' });

registerTool('books/owner-draws', async (ctx) => {
  return page(ctx, 'Owner draws', 'owner-draws', async (s, perms) => {
    const back = `/books/owner-draws?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'record-draw': { perm: 'books.edit', run: (b) => qbo2.createDraw(s, b), done: 'Recorded and posted: draws hit Owner Draw equity, contributions hit Owner Equity, the bank side is the other half.' },
    }, back);
    const rows = await qbo2.listDraws(s);
    const year = new Date().toISOString().slice(0, 4);
    const ytd = rows.filter((r) => String(r.draw_date || '').startsWith(year));
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'owner-draws'), ...outcome,
      kpis: [{ label: `Draws ${year}`, value: $(ytd.filter((r) => r.kind === 'draw').reduce((a, r) => a + Number(r.amount_cents || 0), 0)) }, { label: `Contributions ${year}`, value: $(ytd.filter((r) => r.kind === 'contribution').reduce((a, r) => a + Number(r.amount_cents || 0), 0)) }],
      tables: [{ title: 'Owner draws & contributions', columns: [{ key: 'date', label: 'Date' }, { key: 'kind', label: 'Kind' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'memo', label: 'Memo' }],
        rows: rows.map((r) => ({ date: r.draw_date, kind: r.kind, amount: charts.dollars(r.amount_cents), memo: r.memo })) }],
      extra: { perms, pid: s.projectId, note: 'Draws are not salary and not an expense: they move equity. If you pay yourself through Payroll, use the Payroll page instead.', forms: [
        { action: 'record-draw', title: 'Record a draw or contribution', fields: [{ name: 'kind', label: 'Kind (draw or contribution)', required: 1 }, { name: 'amount', label: 'Amount $', required: 1 }, { name: 'draw_date', label: 'Date', type: 'date' }, { name: 'memo', label: 'Memo' }, { name: 'bank_account_id', label: 'Bank account id (blank = default bank)' }] },
      ] },
    };
  });
}, { cost: 'local' });
