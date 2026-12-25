// Books PR 7b pages. They are all amount-bearing, book-wide views: books.view + money.view and no assigned-only users.
import { registerTool } from './registry.js';
import { perform } from './books.js';
import { planGate, noBook } from './books-planning.js';
import * as charts from '../books/charts.js';
import * as p7b from '../books/p7b.js';
import * as loans from '../books/loans.js';

const TABS = [['inventory', 'Inventory'], ['fixed-assets', 'Fixed assets'], ['loans', 'Loans'], ['statements', 'Statements'], ['marketing-roi', 'Marketing ROI']];
const head = (pid, active) => ({ title: 'Inventory and assets', tabs: TABS.map(([slug, label]) => ({ label, href: `/books/${slug}?project=${pid}`, active: slug === active })), actions: [] });
const month = () => new Date().toISOString().slice(0, 7);
const safeMonth = (v, fallback) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(v || '')) ? String(v) : fallback;
const idParam = (v) => (/^\d{1,18}$/.test(String(v || '')) ? Number(v) : 0);
// The JSON surface (page format=json and the API) cannot serialize BigInt: account rows carry a BigInt
// balance and move rows carry BigInt amounts, so both are flattened before they enter the view model
// (the same conversion books/accounts applies to its own account list). Fixed-asset rows spread the raw
// DB row, so their id/account columns ride the same conversion (money already arrives as strings).
const plainAccount = (a) => ({ ...a, id: Number(a.id), balance_cents: Number(a.balance_cents) });
const plainMove = (m) => ({ ...m, id: Number(m.id), item_id: Number(m.item_id), job_id: Number(m.job_id), journal_id: Number(m.journal_id), delta_milli: String(m.delta_milli), value_cents: String(m.value_cents) });
const plainAsset = (x) => ({ ...x, id: Number(x.id), workspace_id: Number(x.workspace_id), project_id: Number(x.project_id), asset_account_id: Number(x.asset_account_id), accumulated_account_id: Number(x.accumulated_account_id), expense_account_id: Number(x.expense_account_id), acquisition_account_id: Number(x.acquisition_account_id), acquisition_journal_id: Number(x.acquisition_journal_id || 0), disposal_journal_id: Number(x.disposal_journal_id || 0), useful_life_months: Number(x.useful_life_months), cost_cents: String(x.cost_cents), salvage_cents: String(x.salvage_cents), accumulated_cents: String(x.accumulated_cents), monthly_depreciation_cents: String(x.monthly_depreciation_cents), book_value_cents: String(x.book_value_cents) });
const dollars = (v) => charts.dollars(v);
const noSetup = async (s, outcome) => {
  const st = await charts.settingsRow(s);
  return !st || !st.backfill_from ? { ...noBook(s.projectId), ...outcome } : null;
};
async function gate(ctx, label) {
  const g = await planGate(ctx, label);
  if (g.vm) return g;
  const state = await noSetup(g.s, {});
  return state ? { vm: state } : g;
}

registerTool('books/inventory', async (ctx) => {
  const g = await gate(ctx, 'Inventory'); if (g.vm) return g.vm;
  const { s, perms } = g; const back = `/books/inventory?project=${s.projectId}`;
  const outcome = await perform(ctx, perms, {
    'add-item': { perm: 'books.edit', run: (b) => p7b.createInventoryItem(s, b), done: 'Inventory item added.' },
    'record-move': { perm: 'books.edit', run: (b) => p7b.recordInventoryMove(s, b), done: 'Stock movement recorded.' },
    archive: { perm: 'books.edit', run: (b) => p7b.archiveInventoryItem(s, b), done: 'Inventory item archived.' },
  }, back);
  const [items, accounts] = await Promise.all([p7b.listInventory(s), charts.listAccounts(s)]);
  const selected = idParam(ctx.req.query.item_id) || items[0]?.id || 0;
  const moves = (selected ? await p7b.inventoryMoves(s, selected) : []).map(plainMove);
  const accountOptions = accounts.filter((a) => a.active).map(plainAccount);
  return {
    state: 'ok', view: 'books-inventory', head: head(s.projectId, 'inventory'), ...outcome,
    kpis: [{ label: 'Items', value: items.length }, { label: 'Inventory value', value: `$${dollars(items.reduce((n, x) => n + BigInt(x.value_cents), 0n))}` }, { label: 'At reorder point', value: items.filter((x) => x.low).length }],
    tables: [{ title: 'Inventory on hand', columns: [{ key: 'sku', label: 'SKU' }, { key: 'name', label: 'Item' }, { key: 'quantity', label: 'On hand', align: 'right' }, { key: 'unit', label: 'Unit' }, { key: 'unit_cost', label: 'Unit cost $', align: 'right' }, { key: 'value', label: 'Value $', align: 'right' }, { key: 'reorder', label: 'Reorder at', align: 'right' }, { key: 'status', label: 'Status' }], rows: items.map((x) => ({ href: `${back}&item_id=${x.id}`, sku: x.sku, name: x.name, quantity: p7b.fmtQty(x.on_hand_milli), unit: x.unit, unit_cost: dollars(x.unit_cost_cents), value: dollars(x.value_cents), reorder: p7b.fmtQty(x.reorder_at_milli), status: x.low ? 'Reorder' : 'In stock' })) }],
    extra: { pid: s.projectId, perms, items, selected, moves, asset_accounts: accountOptions.filter((a) => a.type === 'asset' && a.detail_type === 'inventory_asset'), expense_accounts: accountOptions.filter((a) => a.type === 'expense'), receipt_accounts: accountOptions.filter((a) => a.is_bank || ['checking', 'savings', 'cash', 'credit_card', 'accounts_payable'].includes(a.detail_type)) },
  };
}, { cost: 'local' });
registerTool('books/inventory-value', async (ctx) => {
  const g = await gate(ctx, 'Inventory value'); if (g.vm) return g.vm;
  const { s } = g; const items = await p7b.listInventory(s);
  const total = items.reduce((n, x) => n + BigInt(x.value_cents), 0n);
  return {
    state: 'ok', view: 'books-inventory-value', head: head(s.projectId, 'inventory'),
    kpis: [{ label: 'Inventory value', value: `$${dollars(total)}` }, { label: 'Items', value: items.length }, { label: 'At reorder point', value: items.filter((x) => x.low).length }],
    tables: [{ title: 'Inventory valuation', columns: [{ key: 'sku', label: 'SKU' }, { key: 'name', label: 'Item', link: 'href' }, { key: 'quantity', label: 'On hand', align: 'right' }, { key: 'unit', label: 'Unit' }, { key: 'unit_cost', label: 'Unit cost $', align: 'right' }, { key: 'value', label: 'Value $', align: 'right' }, { key: 'status', label: 'Status' }], rows: items.map((x) => ({ href: `/books/inventory?project=${s.projectId}&item_id=${x.id}`, sku: x.sku, name: x.name, quantity: p7b.fmtQty(x.on_hand_milli), unit: x.unit, unit_cost: dollars(x.unit_cost_cents), value: dollars(x.value_cents), status: x.low ? 'Reorder' : 'In stock' })) }],
    extra: { pid: s.projectId },
  };
}, { cost: 'local' });

registerTool('books/fixed-assets', async (ctx) => {
  const g = await gate(ctx, 'Fixed assets'); if (g.vm) return g.vm;
  const { s, perms } = g; const back = `/books/fixed-assets?project=${s.projectId}`;
  const outcome = await perform(ctx, perms, {
    'add-asset': { perm: 'books.edit', run: (b) => p7b.createFixedAsset(s, b), done: 'Asset recorded and the acquisition entry posted.' },
    'post-depreciation': { perm: 'books.edit', run: (b) => p7b.runDepreciation(s, b), done: 'Depreciation posted.' },
    'retire-asset': { perm: 'books.edit', run: (b) => p7b.disposeFixedAsset(s, b), done: 'Asset retired and its remaining book value written off.' },
  }, back);
  const [rawAssets, accounts] = await Promise.all([p7b.fixedAssets(s), charts.listAccounts(s)]);
  const assets = rawAssets.map(plainAsset);
  const active = accounts.filter((a) => a.active).map(plainAccount);
  return {
    state: 'ok', view: 'books-fixed-assets', head: head(s.projectId, 'fixed-assets'), ...outcome,
    kpis: [{ label: 'Assets', value: assets.length }, { label: 'Original cost', value: `$${dollars(assets.reduce((n,x)=>n+BigInt(x.cost_cents),0n))}` }, { label: 'Book value', value: `$${dollars(assets.reduce((n,x)=>n+BigInt(x.book_value_cents),0n))}` }],
    tables: [{ title: 'Fixed assets', columns: [{ key: 'name', label: 'Asset' }, { key: 'serial_no', label: 'Serial' }, { key: 'acquired_on', label: 'Acquired' }, { key: 'cost', label: 'Cost $', align: 'right' }, { key: 'monthly', label: 'Monthly preview $', align: 'right' }, { key: 'accumulated', label: 'Depreciated $', align: 'right' }, { key: 'book_value', label: 'Book value $', align: 'right' }, { key: 'life', label: 'Life' }, { key: 'status', label: 'Status' }], rows: assets.map((x) => ({ name: x.name, serial_no: x.serial_no, acquired_on: String(x.acquired_on).slice(0,10), cost: dollars(x.cost_cents), monthly: dollars(x.monthly_depreciation_cents), accumulated: dollars(x.accumulated_cents), book_value: dollars(x.book_value_cents), life: `${x.useful_life_months} months`, status: x.disposed_on ? `Disposed ${String(x.disposed_on).slice(0,10)}` : 'Active' })) }],
    extra: { pid: s.projectId, perms, assets, accounts: active, fixed_accounts: active.filter((a) => ['fixed_asset', 'fixed_asset_equipment'].includes(a.detail_type)), accumulated_accounts: active.filter((a) => a.detail_type === 'accumulated_depreciation'), expense_accounts: active.filter((a) => a.type === 'expense'), funding_accounts: active.filter((a) => a.is_bank || ['checking', 'savings', 'cash', 'credit_card', 'accounts_payable'].includes(a.detail_type)), period: safeMonth(ctx.req.query.period, month()) },
  };
}, { cost: 'local' });

registerTool('books/statements', async (ctx) => {
  const g = await gate(ctx, 'Customer statements'); if (g.vm) return g.vm;
  const { s, perms } = g; const back = `/books/statements?project=${s.projectId}`;
  const outcome = await perform(ctx, perms, {
    'create-statements': { perm: 'books.edit', run: (b) => p7b.createStatements(s, b), done: 'Customer statement snapshot(s) created.' },
  }, back);
  const [contacts, statements] = await Promise.all([p7b.statementContacts(s), p7b.listStatements(s)]);
  return {
    state: 'ok', view: 'books-statements', head: head(s.projectId, 'statements'), ...outcome,
    kpis: [{ label: 'Customer statements', value: statements.length }, { label: 'Customers with an open balance', value: contacts.filter((c) => BigInt(c.balance_cents) > 0n).length }],
    tables: [{ title: 'Created statements', columns: [{ key: 'contact_name', label: 'Customer' }, { key: 'kind', label: 'Format' }, { key: 'period', label: 'Period' }, { key: 'balance', label: 'Balance due $', align: 'right' }, { key: 'pdf', label: 'PDF', link: 'pdf_href' }], rows: statements.map((x) => ({ contact_name: x.contact_name, kind: x.kind === 'open_item' ? 'Itemized activity' : 'Balance forward', period: `${String(x.from_on).slice(0,10)} to ${String(x.to_on).slice(0,10)}`, balance: dollars(x.balance_cents), pdf: 'Download', pdf_href: `/books/statements/${x.id}.pdf?project=${s.projectId}` })) }],
    extra: { pid: s.projectId, perms, contacts, from_on: safeMonth(ctx.req.query.from_on, month()) + '-01', to_on: new Date().toISOString().slice(0,10) },
  };
}, { cost: 'local' });

registerTool('books/marketing-roi', async (ctx) => {
  const g = await gate(ctx, 'Marketing ROI'); if (g.vm) return g.vm;
  const { s, perms } = g; const current = month();
  const from = safeMonth(ctx.req.query.from, current); const to = safeMonth(ctx.req.query.to, current);
  const back = `/books/marketing-roi?project=${s.projectId}&from=${from}&to=${to}`;
  const outcome = await perform(ctx, perms, {
    'save-spend': { perm: 'books.edit', run: (b) => p7b.saveMarketingSpend(s, b), done: 'Marketing spend saved.' },
    'delete-spend': { perm: 'books.edit', run: (b) => p7b.deleteMarketingSpend(s, b), done: 'Marketing spend removed.' },
  }, back);
  const report = await p7b.marketingRoi(s, { from, to, basis: ctx.req.query.basis });
  const pct = (bp) => bp == null ? '—' : `${(Number(bp) / 100).toFixed(2)}%`;
  const totals = report.totals;
  return {
    state: 'ok', view: 'books-marketing-roi', head: head(s.projectId, 'marketing-roi'), ...outcome,
    kpis: [{ label: 'Marketing spend', value: `$${dollars(totals.spend_cents)}` }, { label: 'Leads created', value: totals.leads }, { label: `Ledger income (${report.basis})`, value: `$${dollars(totals.revenue_cents)}` }],
    tables: [{ title: `Return by channel, ${from} to ${to}`, columns: [{ key: 'channel', label: 'Channel' }, { key: 'spend', label: 'Spend $', align: 'right' }, { key: 'leads', label: 'Leads', align: 'right' }, { key: 'cpl', label: 'Cost per lead $', align: 'right' }, { key: 'revenue', label: `Ledger income (${report.basis}) $`, align: 'right' }, { key: 'roi', label: 'Return after spend', align: 'right' }], rows: report.channels.map((x) => ({ channel: x.channel, spend: dollars(x.spend_cents), leads: x.leads, cpl: x.cost_per_lead_cents == null ? '—' : dollars(x.cost_per_lead_cents), revenue: dollars(x.revenue_cents), roi: x.roi_bp == null ? '—' : pct(x.roi_bp) })) }],
    extra: { pid: s.projectId, perms, from, to, basis: report.basis, currentMonth: current, spend: report.spend.map((x) => ({ id: Number(x.id), month: x.month, channel: x.channel, spend: dollars(x.spend_cents), note: x.note || '' })) },
  };
}, { cost: 'local' });

// Closeout 3c #104: loan/debt records with a payment schedule and a computed payoff (remaining balance).
registerTool('books/loans', async (ctx) => {
  const g = await gate(ctx, 'Loans'); if (g.vm) return g.vm;
  const { s, perms } = g; const back = `/books/loans?project=${s.projectId}`;
  const outcome = await perform(ctx, perms, {
    'add-loan': { perm: 'books.edit', run: (b) => loans.createLoan(s, b), done: 'Loan recorded.' },
    'edit-loan': { perm: 'books.edit', run: (b) => loans.updateLoan(s, b), done: 'Loan saved.' },
    'archive-loan': { perm: 'books.edit', run: (b) => loans.archiveLoan(s, b), done: 'Loan archived.' },
  }, back);
  const rows = await loans.listLoans(s);
  const open = rows.filter((x) => !x.paid_off);
  const canEdit = perms.books_edit;
  const selectedId = idParam(ctx.req.query.loan_id);
  return {
    state: 'ok', view: 'books-loans', head: { ...head(s.projectId, 'loans'), title: 'Loans' }, ...outcome,
    kpis: [
      { label: 'Loans', value: rows.length },
      { label: 'Payoff total', value: `$${dollars(open.reduce((total, x) => total + BigInt(x.payoff_cents), 0n))}` },
      { label: 'Monthly payments', value: `$${dollars(open.filter((x) => x.frequency === 'monthly').reduce((total, x) => total + BigInt(x.payment_cents), 0n))}` },
    ],
    tables: [{
      title: 'Loans and debts',
      note: 'No loans recorded yet.',
      primary: canEdit ? { label: 'Record loan', href: `${back}#loan-editor` } : undefined,
      columns: [
        { key: 'name', label: 'Loan', link: 'href' }, { key: 'lender', label: 'Lender' },
        { key: 'principal', label: 'Principal $', align: 'right' }, { key: 'rate', label: 'Rate', align: 'right' },
        { key: 'payment', label: 'Payment $', align: 'right' }, { key: 'schedule', label: 'Schedule' },
        { key: 'made', label: 'Payments made', align: 'right' }, { key: 'payoff', label: 'Payoff $', align: 'right' },
        { key: 'left', label: 'Payments left', align: 'right' }, { key: 'next', label: 'Next payment' },
        { key: 'status', label: 'Status' },
      ],
      rows: rows.map((x) => ({
        name: x.name, lender: x.lender,
        href: canEdit ? `${back}&loan_id=${x.id}#loan-editor` : undefined,
        principal: dollars(x.principal_cents), rate: `${x.rate_percent.toFixed(2)}%`,
        payment: dollars(x.payment_cents), schedule: `${x.frequency} from ${x.start_date}`,
        made: x.payments_made, payoff: dollars(x.payoff_cents), left: x.payments_remaining,
        next: x.next_payment_date, status: x.paid_off ? 'Paid off' : 'Open',
      })),
    }],
    computed: 'Payoff is the balance after the recorded payments. The schedule rounds interest to cents each period. A dash under payments left means the entered terms do not pay off within the supported 1,200 payments.',
    extra: { pid: s.projectId, perms, loans: rows, frequencies: loans.FREQUENCIES, selected: rows.find((x) => x.id === selectedId) || null },
  };
}, { cost: 'local' });
