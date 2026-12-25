// src/tools/books-qbo.js — QuickBooks parity pages (2026-12-14): Sales Tax, Payroll, Purchase Orders,
// Sales Receipts, Credit Memos, Reminders (dunning). Same gates as the rest of Books (books.view +
// money.view via payGate; writes books.edit). Record-only: nothing is filed, paid or sent from here.
import { registerTool } from './registry.js';
import * as charts from '../books/charts.js';
import { perform } from './books.js';
import { payGate } from './books-payables.js';
import { noBook } from './books-planning.js';
import * as qbo from '../books/qbo.js';

const $ = (c) => `$${charts.dollars(c)}`;
const TABS = [['tax', 'Sales Tax'], ['payroll', 'Payroll'], ['purchase-orders', 'Purchase Orders'], ['sales-receipts', 'Sales Receipts'], ['credit-memos', 'Credit Memos'], ['dunning', 'Reminders']];
const head = (pid, active) => ({ title: 'Tax, Payroll & Orders', tabs: TABS.map(([slug, label]) => ({ label, href: `/books/${slug}?project=${pid}`, active: slug === active })), actions: [] });

async function page(ctx, what, active, build) {
  const g = await payGate(ctx, what);
  if (g.vm) return g.vm;
  const { s, perms } = g;
  if (!(await charts.settingsRow(s))) return noBook(s.projectId);
  return build(s, perms);
}
const linesOf = (b, prefix) => {
  const out = [];
  for (let i = 1; i <= 10; i += 1) {
    const row = { payee_name: b[`${prefix}_name_${i}`], gross: b[`${prefix}_gross_${i}`], withholding: b[`${prefix}_wh_${i}`], employer_tax: b[`${prefix}_et_${i}`], description: b[`${prefix}_desc_${i}`], qty: b[`${prefix}_qty_${i}`], unit: b[`${prefix}_unit_${i}`], job_id: b[`${prefix}_job_${i}`] };
    if (Object.values(row).some((v) => String(v ?? '').trim() !== '')) out.push(row);
  }
  return out;
};

registerTool('books/tax', async (ctx) => {
  return page(ctx, 'Sales tax', 'tax', async (s, perms) => {
    const back = `/books/tax?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'open-period': { perm: 'books.edit', run: (b) => qbo.openTaxPeriod(s, b), done: 'Tax period opened. The collected amount is read from the ledger for those dates.' },
      'close-period': { perm: 'books.edit', run: (b) => qbo.closeTaxPeriod(s, b), done: 'Period closed. Filing and payment happen outside RankHub; this records them.' },
    }, back);
    const qy = ctx.req.query;
    const rep = await qbo.taxReport(s, { from: qy.from, to: qy.to });
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'tax'), ...outcome,
      kpis: [{ label: 'Sales tax owed (ledger)', value: $(rep.owed_cents) }, { label: 'Collected (period)', value: $(rep.collected_cents) }, { label: 'Remitted (period)', value: $(rep.remitted_cents) }],
      tables: [{ title: 'Tax periods', columns: [{ key: 'agency', label: 'Agency' }, { key: 'period', label: 'Period' }, { key: 'collected', label: 'Collected $', align: 'right' }, { key: 'paid', label: 'Paid $', align: 'right' }, { key: 'status', label: 'Status' }, { key: 'filed', label: 'Filed' }],
        rows: rep.periods.map((p) => ({ agency: p.agency, period: `${p.period_start} to ${p.period_end}`, collected: charts.dollars(p.collected_cents), paid: charts.dollars(p.paid_cents), status: p.status, filed: p.filed_on || '' })) }],
      extra: { perms, pid: s.projectId, note: 'Sales tax is read from the Sales Tax Payable account in the ledger. RankHub does not file or remit tax: file with the agency, pay it, then close the period here with the amount paid.', forms: [
        { action: 'open-period', title: 'Open a tax period', fields: [{ name: 'agency', label: 'Agency' }, { name: 'period_start', label: 'Period start', type: 'date', required: 1 }, { name: 'period_end', label: 'Period end', type: 'date', required: 1 }] },
        { action: 'close-period', title: 'Close a period (filed + paid outside RankHub)', fields: [{ name: 'id', label: 'Period id', required: 1 }, { name: 'paid', label: 'Amount paid $', required: 1 }, { name: 'filed_on', label: 'Filed on', type: 'date' }] },
      ], list_ids: rep.periods.map((p) => `#${p.id} ${p.agency} ${p.period_start} to ${p.period_end} (${p.status})`) },
    };
  });
}, { cost: 'local' });

registerTool('books/payroll', async (ctx) => {
  return page(ctx, 'Payroll', 'payroll', async (s, perms) => {
    const back = `/books/payroll?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'create-run': { perm: 'books.edit', run: (b) => qbo.createPayrollRun(s, { run_date: b.run_date, period_start: b.period_start, period_end: b.period_end, lines: linesOf(b, 'pay') }), done: 'Payroll run saved as a draft. Post it to write it into the ledger.' },
      'post-run': { perm: 'books.edit', run: (b) => qbo.postPayrollRun(s, b), done: 'Run posted: wages and payroll taxes are in the ledger, net pay out of the bank account.' },
    }, back);
    const runs = await qbo.listPayrollRuns(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'payroll'), ...outcome,
      kpis: [{ label: 'Runs', value: runs.length }, { label: 'Gross (shown runs)', value: $(runs.reduce((a, r) => a + Number(r.gross_cents || 0), 0)) }],
      tables: [{ title: 'Payroll runs', columns: [{ key: 'id', label: '#' }, { key: 'date', label: 'Pay date' }, { key: 'gross', label: 'Gross $', align: 'right' }, { key: 'wh', label: 'Withholding $', align: 'right' }, { key: 'et', label: 'Employer tax $', align: 'right' }, { key: 'net', label: 'Net $', align: 'right' }, { key: 'status', label: 'Status' }],
        rows: runs.map((r) => ({ id: r.id, date: r.run_date, gross: charts.dollars(r.gross_cents), wh: charts.dollars(r.withholding_cents), et: charts.dollars(r.employer_tax_cents), net: charts.dollars(r.net_cents), status: r.status })) }],
      extra: { perms, pid: s.projectId, note: 'The register records pay and posts it to the ledger. Payroll tax filing and paying the tax agencies happen outside RankHub.', forms: [
        { action: 'create-run', title: 'New payroll run (up to 10 payees)', fields: [{ name: 'run_date', label: 'Pay date', type: 'date', required: 1 }, { name: 'period_start', label: 'Period start', type: 'date' }, { name: 'period_end', label: 'Period end', type: 'date' },
          ...[1, 2, 3].flatMap((i) => [{ name: `pay_name_${i}`, label: `Payee ${i} name` }, { name: `pay_gross_${i}`, label: `Payee ${i} gross $` }, { name: `pay_wh_${i}`, label: `Payee ${i} withholding $` }, { name: `pay_et_${i}`, label: `Payee ${i} employer tax $` }])] },
        { action: 'post-run', title: 'Post a draft run to the ledger', fields: [{ name: 'id', label: 'Run id', required: 1 }] },
      ], list_ids: runs.map((r) => `#${r.id} ${r.run_date} (${r.status})`) },
    };
  });
}, { cost: 'local' });

registerTool('books/purchase-orders', async (ctx) => {
  return page(ctx, 'Purchase orders', 'purchase-orders', async (s, perms) => {
    const back = `/books/purchase-orders?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'create-po': { perm: 'books.edit', run: (b) => qbo.createPo(s, { supplier: b.supplier, vendor_id: b.vendor_id, job_id: b.job_id, po_date: b.po_date, expected_date: b.expected_date, lines: linesOf(b, 'po') }), done: 'Purchase order created.' },
      'convert-po': { perm: 'books.edit', run: (b) => qbo.convertPoToBill(s, b), done: 'Order converted to a bill in Accounts Payable.' },
    }, back);
    const pos = await qbo.listPos(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'purchase-orders'), ...outcome,
      kpis: [{ label: 'Open orders', value: pos.filter((p) => p.status === 'open').length }, { label: 'Open total', value: $(pos.filter((p) => p.status === 'open').reduce((a, p) => a + Number(p.total_cents || 0), 0)) }],
      tables: [{ title: 'Purchase orders', columns: [{ key: 'id', label: '#' }, { key: 'date', label: 'Date' }, { key: 'supplier', label: 'Supplier' }, { key: 'total', label: 'Total $', align: 'right' }, { key: 'status', label: 'Status' }],
        rows: pos.map((p) => ({ id: p.id, date: p.po_date, supplier: p.supplier, total: charts.dollars(p.total_cents), status: p.status })) }],
      extra: { perms, pid: s.projectId, note: 'Convert an order to a bill when the goods arrive: it lands in Accounts Payable through the normal bill flow.', forms: [
        { action: 'create-po', title: 'New purchase order (up to 10 lines)', fields: [{ name: 'supplier', label: 'Supplier', required: 1 }, { name: 'po_date', label: 'Order date', type: 'date' }, { name: 'expected_date', label: 'Expected', type: 'date' }, { name: 'job_id', label: 'Job id (optional)' },
          ...[1, 2, 3].flatMap((i) => [{ name: `po_desc_${i}`, label: `Line ${i} description` }, { name: `po_qty_${i}`, label: `Line ${i} qty` }, { name: `po_unit_${i}`, label: `Line ${i} unit price $` }])] },
        { action: 'convert-po', title: 'Convert an order to a bill', fields: [{ name: 'id', label: 'Order id', required: 1 }] },
      ], list_ids: pos.map((p) => `#${p.id} ${p.supplier} ${p.po_date} (${p.status})`) },
    };
  });
}, { cost: 'local' });

registerTool('books/sales-receipts', async (ctx) => {
  return page(ctx, 'Sales receipts', 'sales-receipts', async (s, perms) => {
    const back = `/books/sales-receipts?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'create-receipt': { perm: 'books.edit', run: (b) => qbo.createSalesReceipt(s, b), done: 'Sales receipt posted: money in Undeposited Funds, income and tax in the ledger. No receivable was created.' },
    }, back);
    const rows = await qbo.listSalesReceipts(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'sales-receipts'), ...outcome,
      kpis: [{ label: 'Receipts', value: rows.length }, { label: 'Total', value: $(rows.reduce((a, r) => a + Number(r.total_cents || 0), 0)) }],
      tables: [{ title: 'Sales receipts (cash sales, no invoice)', columns: [{ key: 'id', label: '#' }, { key: 'date', label: 'Date' }, { key: 'party', label: 'Customer' }, { key: 'sub', label: 'Sale $', align: 'right' }, { key: 'tax', label: 'Tax $', align: 'right' }, { key: 'total', label: 'Total $', align: 'right' }],
        rows: rows.map((r) => ({ id: r.id, date: r.receipt_date, party: r.party, sub: charts.dollars(r.subtotal_cents), tax: charts.dollars(r.tax_cents), total: charts.dollars(r.total_cents) })) }],
      extra: { perms, pid: s.projectId, note: 'A sales receipt is a cash sale: the money is received now, so no invoice and no A/R. Deposit it later from Books › Record Deposit.', forms: [
        { action: 'create-receipt', title: 'New sales receipt', fields: [{ name: 'party', label: 'Customer', required: 1 }, { name: 'receipt_date', label: 'Date', type: 'date' }, { name: 'amount', label: 'Sale amount $ (before tax)', required: 1 }, { name: 'tax', label: 'Sales tax $' }, { name: 'job_id', label: 'Job id (optional)' }] },
      ] },
    };
  });
}, { cost: 'local' });

registerTool('books/credit-memos', async (ctx) => {
  return page(ctx, 'Credit memos', 'credit-memos', async (s, perms) => {
    const rows = await qbo.listCreditMemos(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'credit-memos'),
      kpis: [{ label: 'Credit memos', value: rows.length }, { label: 'Total credited', value: $(rows.reduce((a, r) => a + Number(r.total_cents || 0), 0)) }],
      tables: [{ title: 'Credit memos (created in Sales, posted by Books)', columns: [{ key: 'number', label: 'Number' }, { key: 'party', label: 'Customer' }, { key: 'date', label: 'Date' }, { key: 'total', label: 'Total $', align: 'right' }, { key: 'status', label: 'Status' }],
        rows: rows.map((r) => ({ number: r.number || `#${r.id}`, party: r.party || '', date: r.issue_date || '', total: charts.dollars(r.total_cents), status: r.status })) }],
      extra: { perms, pid: s.projectId, note: 'Credit memos are created on the customer document in Sales; Books posts them to the ledger when they are applied. This page is the Books view of every credit memo in this book.' },
    };
  });
}, { cost: 'local' });

registerTool('books/dunning', async (ctx) => {
  return page(ctx, 'Reminders', 'dunning', async (s, perms) => {
    const back = `/books/dunning?project=${s.projectId}`;
    const outcome = await perform(ctx, perms, {
      'build-queue': { perm: 'books.edit', run: () => qbo.buildDunningQueue(s), done: 'Reminder drafts built from open A/R. Nothing was sent.' },
      'mark-sent': { perm: 'books.edit', run: (b) => qbo.setDunningStatus(s, { ...b, status: 'sent' }), done: 'Marked sent. Only mark this after you actually sent the reminder.' },
      skip: { perm: 'books.edit', run: (b) => qbo.setDunningStatus(s, { ...b, status: 'skipped' }), done: 'Skipped.' },
    }, back);
    const rows = await qbo.listDunning(s);
    return {
      state: 'ok', view: 'books-qbo', head: head(s.projectId, 'dunning'), ...outcome,
      kpis: [{ label: 'Draft reminders', value: rows.filter((r) => r.status === 'draft').length }, { label: 'Draft balance', value: $(rows.filter((r) => r.status === 'draft').reduce((a, r) => a + Number(r.balance_cents || 0), 0)) }],
      tables: [{ title: 'Reminder queue (drafts first, nothing auto-sends)', columns: [{ key: 'id', label: '#' }, { key: 'party', label: 'Customer' }, { key: 'balance', label: 'Balance $', align: 'right' }, { key: 'age', label: 'Days late', align: 'right' }, { key: 'status', label: 'Status' }],
        rows: rows.map((r) => ({ id: r.id, party: r.party, balance: charts.dollars(r.balance_cents), age: r.age_days, status: r.status })) }],
      extra: { perms, pid: s.projectId, note: 'Reminders are drafts. RankHub never auto-sends them: review, send through your normal channel, then mark sent here.', forms: [
        { action: 'build-queue', title: 'Build drafts from open A/R', fields: [] },
        { action: 'mark-sent', title: 'Mark a reminder sent', fields: [{ name: 'id', label: 'Reminder id', required: 1 }] },
        { action: 'skip', title: 'Skip a reminder', fields: [{ name: 'id', label: 'Reminder id', required: 1 }] },
      ], list_ids: rows.map((r) => `#${r.id} ${r.party} (${r.status})`) },
    };
  });
}, { cost: 'local' });
