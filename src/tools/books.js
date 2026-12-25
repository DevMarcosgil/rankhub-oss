// src/tools/books.js — the Books app's pages (spec docs/superpowers/specs/2026-10-07-books-app-design.md). Each page is
// a tool at /books/<slug> (src/ia.js books toolkit); the toolkit gate in src/app.js answers 403 for a workspace without
// the books app before any handler here runs. Every page needs books.view; amounts need money.view (hideLaborMoney
// nulls *_cents, drops "$" columns and money KPIs, src/field/team.js); writes name their own permission.
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as charts from '../books/charts.js';
import * as backfill from '../books/backfill.js';
import * as ledger from '../books/ledger.js';
import * as reports from '../books/reports.js';
import * as reconcile from '../books/reconcile.js';
import * as exclusions from '../books/exclusions.js';
import * as deposits from '../books/deposits.js';
import * as alerts from '../books/alerts.js';
import * as openItems from '../books/open-items.js';
import * as bankAccounts from '../books/bank-accounts.js';
import * as fstore from '../field/store.js';
import * as payables from '../books/payables.js'; // Books PR 5
import * as bills from '../books/bills.js'; // Books PR 5
import * as vendorsLib from '../books/vendors.js'; // Books PR 5
import * as qbo from '../books/qbo.js'; // QBO parity: sales-tax owed for the Home KPI

export const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. A book belongs to a project (one per business).' };

export async function gate(ctx, what) {
  if (!ctx.project) return { vm: noProject };
  const s = scopeOf(ctx);
  const perms = await team.permFlags(s);
  if (!perms.books_view) return { vm: team.denied('books.view', what) };
  return { s, perms };
}
// hideLaborMoney leaves table.totals alone; Books totals are "$" labelled, so they go too.
export function moneyGate(vm, perms) {
  if (perms.money_view) return vm;
  const out = team.hideLaborMoney(vm, 'Amounts are hidden for your role (money.view). Ask the workspace owner to change your role on Team.');
  for (const t of out.tables || []) if (Array.isArray(t.totals)) t.totals = t.totals.filter((x) => !/\$/.test(String(x.label || '')));
  return out;
}
// One POST action from a table { action: { perm, run(body), done, to?(result) } }. The POST body is merged into
// req.query by the tool page (src/app.js:578). A browser gets a redirect with ?saved=<action>; JSON gets result.
export async function perform(ctx, perms, table, back) {
  if (ctx.req.method !== 'POST') return {};
  const b = ctx.req.query;
  const name = String(b.action || '');
  const a = table[name];
  if (!a) return { statusCode: 400, flash: 'Unknown action', error: 'Unknown action' };
  if (!perms[a.perm.replace('.', '_')]) {
    const msg = `This needs the "${a.perm}" permission (${team.PERMISSION_LABELS[a.perm]}). Ask the workspace owner to change your role on Team.`;
    return { statusCode: 403, flash: msg, error: msg };
  }
  try {
    const result = await a.run(b);
    const to = a.to ? a.to(result) : back;
    return { result, flash: a.done, redirect: `${to}${to.includes('?') ? '&' : '?'}saved=${encodeURIComponent(name)}` };
  } catch (e) {
    if (!e.crm) throw e;
    return { statusCode: e.statusCode, flash: e.message, error: e.message };
  }
}

registerTool('books/home', async (ctx) => {
  const g = await gate(ctx, 'Books');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const settings = await charts.settingsRow(s);
  const source = { name: 'RankHub Books (own ledger)', fetchedAt: new Date().toISOString(), cost: 0 };
  if (!settings || !settings.backfill_from) {
    return { state: 'ok', view: 'books-home', source, extra: { perms, ready: false, seeded: !!settings, pid: s.projectId } };
  }
  const basis = await charts.accountingBasis(s);
  const t = await reports.homeTiles(s, undefined, basis);
  const tax = await qbo.taxReport(s, {}).catch(() => ({ owed_cents: 0 }));
  const rec = await reconcile.reconcile(s); // the Balanced with Jobs chip
  const al = await alerts.computeAlerts(s); // Books Alerts (2026-10-08): the red count on Books Home and the Books nav
  const toReview = await bankAccounts.linesToReview(s); // Books PR 4: a count, never an amount
  const $ = (c) => `$${charts.dollars(c)}`;
  const vm = {
    state: 'ok', view: 'books-home', source,
    kpis: [
      { label: 'Cash', value: $(t.cash_cents), sub: 'bank accounts' }, { label: 'Undeposited funds', value: $(t.undeposited_cents), sub: t.undeposited_cents > 0n ? 'payments not yet deposited' : 'all deposited' }, { label: 'A/R', value: $(t.ar_cents), sub: 'always accrual' }, { label: 'A/P', value: $(t.ap_cents), sub: 'always accrual' },
      { label: 'Net income (month)', value: $(t.net_mtd_cents), sub: basis }, { label: 'Margin (month)', value: t.margin_pct == null ? '—' : `${t.margin_pct}%` },
      { label: 'Bank lines to review', value: toReview, sub: toReview ? 'Books › Bank › Review' : 'nothing waiting' }, { label: 'Sales tax owed', value: $(tax.owed_cents), sub: 'Books > Sales Tax' },
    ],
    extra: { perms, ready: true, seeded: true, pid: s.projectId, basis, undeposited_cents: perms.money_view ? Number(t.undeposited_cents) : null, backfill_from: new Date(settings.backfill_from).toISOString().slice(0, 10), counts: backfill.lastCounts(settings), jobs_balance: { balanced: rec.balanced, verdict: perms.money_view ? rec.verdict : 'Off' }, alerts: { count: al.count, counts: al.counts } },
  };
  // Margin is a ratio of amounts, so it goes with them for a role without money.view.
  if (!perms.money_view) vm.kpis = vm.kpis.filter((k) => !/^Margin/.test(k.label));
  return moneyGate(vm, perms);
}, { cost: 'local' });

// ---- Books P2 Task 2: chart setup, accounts, register ----
const iso = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
// A named ?basis= wins. Anything else (including a missing one) is the book's Accounting basis, cash by default.
async function pageBasis(scope, raw) {
  return charts.namedBasis(raw) || charts.accountingBasis(scope);
}
const setupFirst = (pid) => ({ state: 'empty', message: 'This book has no chart of accounts yet. Set it up on Books › Settings.', actions: [{ label: 'Set up this book', href: `/books/settings?project=${pid}` }] });

registerTool('books/settings', async (ctx) => {
  const g = await gate(ctx, 'Books settings');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const outcome = await perform(ctx, perms, {
    setup: { perm: 'books.close', run: (b) => charts.setupBook(s, b), done: 'Chart set up.' },
    'save-settings': { perm: 'books.edit', run: (b) => charts.saveSettings(s, b), done: 'Saved.' },
    'run-backfill': { perm: 'books.close', run: (b) => backfill.runBackfill(s, b), done: 'Back-fill finished.' },
    'repost-ar': { perm: 'books.close', run: () => backfill.repostFieldAr(s), done: 'Job A/R lines checked. Only rows with no ledger entry were posted.' },
    'set-payments-to-bank': { perm: 'books.close', run: (b) => deposits.setPaymentsToBank(s, b), done: 'Saved. New payments follow this setting.' },
    'save-approval': { perm: 'books.close', run: (b) => payables.savePolicy(s, b), done: 'Approval rule saved.' },
  }, `/books/settings?project=${s.projectId}`);
  const settings = await charts.settingsRow(s);
  // The default-account pickers need no amounts: the list carries no balance, so books.view without money.view sees
  // none (moneyGate below still runs, as on the other Books pages).
  const accounts = settings ? (await charts.listAccounts(s)).map((a) => ({ id: Number(a.id), number: a.number, name: a.name, type: a.type, detail_type: a.detail_type, is_bank: a.is_bank, is_system: a.is_system, active: a.active })) : [];
  const bf = { default_from: backfill.DEFAULT_START, from: settings?.backfill_from ? new Date(settings.backfill_from).toISOString().slice(0, 10) : null, at: settings?.backfilled_at || null, counts: backfill.lastCounts(settings) };
  const pol = settings ? await payables.approvalPolicy(null, s) : null;
  const approval = pol ? { on: pol.on, min: charts.dollars(pol.min_cents), needed: pol.needed, group_id: pol.group_id, groups: (await team.listGroups(s)).map((g) => ({ id: Number(g.id), name: g.name })) } : null;
  return moneyGate({ state: 'ok', view: 'books-settings', ...outcome, extra: { perms, settings, accounts, charts: charts.CHARTS, backfill: bf, approval } }, perms);
}, { cost: 'local' });

registerTool('books/accounts', async (ctx) => {
  const g = await gate(ctx, 'The chart of accounts');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const outcome = await perform(ctx, perms, {
    'add-account': { perm: 'books.edit', run: (b) => charts.addAccount(s, b), done: 'Account added.' },
    'edit-account': { perm: 'books.edit', run: (b) => charts.updateAccount(s, b), done: 'Account saved.' },
    'set-active': { perm: 'books.edit', run: (b) => charts.setActive(s, b), done: 'Saved.' },
  }, `/books/accounts?project=${s.projectId}`);
  if (!(await charts.settingsRow(s))) return { ...setupFirst(s.projectId), ...outcome };
  const basis = await pageBasis(s, ctx.req.query.basis);
  const accounts = await charts.listAccounts(s, { basis });
  const vm = {
    state: 'ok', view: 'books-accounts', ...outcome,
    kpis: [{ label: 'Accounts', value: accounts.length }],
    tables: [{
      title: `Chart of accounts (${basis} basis)`,
      columns: [{ key: 'number', label: 'Number' }, { key: 'name', label: 'Name' }, { key: 'type', label: 'Type' }, { key: 'detail_type', label: 'Detail' }, { key: 'status', label: 'Status' }, { key: 'balance', label: 'Balance $', align: 'right' }, { key: 'open', label: '', kind: 'actions' }],
      rows: accounts.map((a) => ({ number: a.number, name: a.name, type: a.type, detail_type: a.detail_type, status: a.active ? (charts.accrualAccount(a.detail_type) ? 'accrual ledger' : (a.is_system ? 'system' : 'active')) : 'inactive', balance: charts.dollars(a.balance_cents), actions: [{ label: 'Register', href: `/books/account?project=${s.projectId}&id=${a.id}&basis=${charts.accrualAccount(a.detail_type) ? 'accrual' : basis}` }] })),
    }],
    extra: { perms, basis, types: charts.TYPES, accounts: accounts.map((a) => ({ ...a, balance_cents: Number(a.balance_cents) })) },
  };
  return moneyGate(vm, perms);
}, { cost: 'local' });

function pagedReport(vm, s, { total, offset, limit }) {
  if (total <= limit) return vm;
  const page = 1 + offset / limit;
  const last = Math.min(offset + limit, total);
  const query = new URLSearchParams({ project: s.projectId });
  for (const [name, value] of Object.entries(vm.extra.filters)) if (value != null) query.set(name, String(value));
  const links = vm.extra.links ||= [];
  const href = n => `${vm.extra.action}?${query}&page=${n}`;
  if (page > 1) links.push({ label: 'Previous page', href: href(page - 1) });
  if (last < total) links.push({ label: 'Next page', href: href(page + 1) });
  vm.extra.pagination = { page, first: offset + 1, last, total };
  // CSV only carries column labels and rows. Keep the window visible in the file, too.
  vm.tables[0].columns[0].label += ` (${offset + 1}–${last} of ${total})`;
  return vm;
}
function reportError(e) {
  if (!e.crm) throw e;
  return { state: 'empty', statusCode: e.statusCode, message: e.message };
}

registerTool('books/account', async (ctx) => {
  const g = await gate(ctx, 'The account register');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  // No id is a page with nothing picked yet (like every other one-record page): 200 and where to pick one. A bad id stays 400/404.
  if (ctx.req.query.id == null || ctx.req.query.id === '') return { state: 'empty', message: 'Pick an account: open one from the Chart of Accounts.', extra: { links: [{ label: 'Chart of Accounts', href: `/books/accounts?project=${s.projectId}` }] } };
  const f = { id: ctx.req.query.id, basis: await pageBasis(s, ctx.req.query.basis), from: iso(ctx.req.query.from), to: iso(ctx.req.query.to) };
  let reg;
  try { reg = await charts.accountRegister(s, { ...f, page: ctx.req.query.page }); } catch (e) { return reportError(e); }
  const vm = {
    state: 'ok', view: 'books-report',
    kpis: [{ label: 'Opening', value: `$${charts.dollars(reg.opening_cents)}` }, { label: 'Closing', value: `$${charts.dollars(reg.closing_cents)}` }, { label: 'Lines', value: reg.total }],
    tables: [{
      title: `${reg.account.number} ${reg.account.name} (${reg.basis} basis)`,
      columns: [{ key: 'date', label: 'Date', link: 'href' }, { key: 'entry', label: 'Entry', link: 'href' }, { key: 'source', label: 'Source' }, { key: 'memo', label: 'Memo', link: 'href' }, { key: 'debit', label: 'Debit $', align: 'right' }, { key: 'credit', label: 'Credit $', align: 'right' }, { key: 'balance', label: 'Balance $', align: 'right' }, { key: 'open', label: '', kind: 'actions' }],
      rows: reg.rows.map((r) => ({ href: entryHref(s, r.journal_id), date: r.entry_date, entry: `#${r.journal_id}`, source: `${r.source_kind}${Number(r.source_id) ? ` #${r.source_id}` : ''}${Number(r.reversal_of_id) ? ' (reversal)' : ''}`, memo: r.line_memo || r.memo, debit: Number(r.debit_cents) ? charts.dollars(r.debit_cents) : '', credit: Number(r.credit_cents) ? charts.dollars(r.credit_cents) : '', balance: charts.dollars(r.balance_cents), actions: [{ label: 'Entry', href: `/books/journal-entry?project=${s.projectId}&id=${r.journal_id}` }] })),
    }],
    extra: { filters: { id: Number(reg.account.id), from: f.from, to: f.to, basis: reg.basis }, accrual_locked: !!reg.accrual_locked, action: '/books/account', opening_cents: Number(reg.opening_cents), closing_cents: Number(reg.closing_cents),
      links: reg.account.detail_type === 'undeposited_funds' && perms.books_edit && reg.closing_cents > 0n ? [{ label: 'Record deposit', href: `/books/deposit?project=${s.projectId}` }] : [] },
  };
  return moneyGate(pagedReport(vm, s, reg), perms);
}, { cost: 'local' });

// ---- Books P2 Task 7: journal, close, reports ----
// Every Books list row opens its entry (Marcos 2026-10-08: "click on an entry, go to it and fix it, or delete it"):
// the date, entry number and memo cells are links, and the row keeps its Open action.
export const entryHref = (s, id) => `/books/journal-entry?project=${s.projectId}&id=${Number(id)}`;
const kindLabel = (e) => `${e.source_kind}${Number(e.source_id) && e.source_kind !== 'manual' ? ` #${e.source_id}` : ''}${Number(e.reversal_of_id) ? ` (reverses #${e.reversal_of_id})` : ''}`;
const money$ = (c) => (big0(c) === 0n ? '' : charts.dollars(c));
const big0 = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));

registerTool('books/journal', async (ctx) => {
  const g = await gate(ctx, 'The journal');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const f = { from: iso(ctx.req.query.from), to: iso(ctx.req.query.to), kind: ledger.KINDS.includes(ctx.req.query.kind) ? ctx.req.query.kind : null };
  let result;
  try { result = await reports.journalPage(s, { ...f, page: ctx.req.query.page }); } catch (e) { return reportError(e); }
  const { entries } = result;
  return moneyGate(pagedReport({
    state: 'ok', view: 'books-report',
    tables: [{ title: 'Journal entries', columns: [{ key: 'date', label: 'Date', link: 'href' }, { key: 'entry', label: 'Entry', link: 'href' }, { key: 'source', label: 'Source' }, { key: 'memo', label: 'Memo', link: 'href' }, { key: 'total', label: 'Amount $', align: 'right' }, { key: 'status', label: 'Status' }, { key: 'open', label: '', kind: 'actions' }],
      rows: entries.map((e) => ({ href: entryHref(s, e.id), date: e.entry_date, entry: `#${e.id}`, source: kindLabel(e), memo: e.memo, total: charts.dollars(e.total_cents), status: Number(e.reversal_of_id) ? 'reversal' : Number(e.locked) ? 'reversed' : 'posted', actions: [{ label: 'Open', href: `/books/journal-entry?project=${s.projectId}&id=${e.id}` }] })) }],
    extra: { filters: f, kinds: ledger.KINDS, action: '/books/journal', links: perms.books_edit ? [{ label: 'New journal entry', href: `/books/journal-new?project=${s.projectId}` }] : [] },
  }, s, result), perms);
}, { cost: 'local' });

registerTool('books/journal-entry', async (ctx) => {
  const g = await gate(ctx, 'A journal entry');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  if ((ctx.req.query.id == null || ctx.req.query.id === '') && ctx.req.method !== 'POST') return { state: 'empty', message: 'Pick an entry: open one from the Journal.', extra: { links: [{ label: 'Journal', href: `/books/journal?project=${s.projectId}` }] } }; // nothing picked yet: 200, as on the account register
  const here = entryHref(s, ctx.req.query.id);
  const may = { mayOverride: !!perms.books_close };
  const outcome = await perform(ctx, perms, {
    reverse: { perm: 'books.edit', run: (b) => ledger.reverseManual(s, b, may), done: 'Deleted (reversed).', to: (r) => entryHref(s, r.id) },
    'delete-entry': { perm: 'books.edit', run: (b) => ledger.deleteManual(s, b, may), done: 'Deleted: a reversal was posted; the entry stays on file as reversed.', to: (r) => entryHref(s, r.id) },
    'remove-source': { perm: 'books.close', run: (b) => exclusions.removeSource(s, b), done: 'Removed from Books. Back-fill and Repost will skip it.', to: () => here },
    'include-again': { perm: 'books.close', run: (b) => exclusions.includeAgain(s, b), done: 'Included in Books again.', to: (r) => entryHref(s, r.id) },
    'undo-deposit': { perm: 'books.edit', run: (b) => deposits.undoDeposit(s, b, may), done: 'Deposit undone: its payments are back in Undeposited Funds.', to: (r) => entryHref(s, r.id) },
  }, here);
  let e;
  try { e = await reports.readEntry(s, ctx.req.query.id); } catch (err) { if (!err.crm) throw err; return { state: 'empty', statusCode: err.statusCode, message: err.message }; }
  const manual = e.entry.source_kind === 'manual';
  const link = await exclusions.sourceLink(s, e.entry);
  const excluded = manual ? null : await exclusions.exclusionOf(s, e.entry.source_kind, e.entry.source_id);
  const settings = await charts.settingsRow(s);
  const closing = settings?.closing_date ? new Date(settings.closing_date).toISOString().slice(0, 10) : null;
  return moneyGate({
    state: 'ok', view: 'books-journal-entry', ...outcome,
    tables: [{ title: `Entry #${e.entry.id} — ${e.entry.entry_date}`, columns: [{ key: 'account', label: 'Account' }, { key: 'basis', label: 'Basis' }, { key: 'debit', label: 'Debit $', align: 'right' }, { key: 'credit', label: 'Credit $', align: 'right' }, { key: 'memo', label: 'Memo' }],
      rows: e.lines.map((l) => ({ account: `${l.number} ${l.name}`, basis: l.basis, debit: money$(l.debit_cents), credit: money$(l.credit_cents), memo: l.memo })) }],
    extra: {
      perms, entry: e.entry, source: kindLabel(e.entry), reversed_by: e.reversed_by, replaced_by: e.replaced_by, override: e.override, manual, pid: s.projectId,
      source_link: link, excluded: excluded ? { reason: excluded.reason, at: excluded.created_at, who: excluded.user_name || excluded.user_email || '', reversal_id: Number(excluded.reversal_id) || null } : null,
      closing_date: closing, in_closed_period: !!(closing && e.entry.entry_date <= closing),
      edit_href: `/books/journal-new?project=${s.projectId}&edit=${Number(e.entry.id)}`,
      deposit: e.entry.source_kind === 'deposit' ? { lines: (await deposits.depositLines(s, e.entry.id)).map((l) => ({ kind: l.source_kind, source_id: Number(l.source_id), amount_cents: Number(l.amount_cents) })) } : null,
    },
  }, perms);
}, { cost: 'local' });

registerTool('books/journal-new', async (ctx) => {
  const g = await gate(ctx, 'A new journal entry');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  // ?edit=<id>: the form opens prefilled with a manual entry; saving reverses it and posts the corrected one, linked.
  const may = { mayOverride: !!perms.books_close };
  const outcome = await perform(ctx, perms, {
    'post-entry': { perm: 'books.edit', run: (b) => (Number(b.replaces) ? ledger.editManual(s, b, may) : ledger.postManual(s, b, may)), done: 'Posted.', to: (r) => entryHref(s, r.id) },
  }, `/books/journal-new?project=${s.projectId}`);
  const settings = await charts.settingsRow(s);
  if (!settings) return { ...setupFirst(s.projectId), ...outcome };
  const accounts = (await charts.listAccounts(s)).filter((a) => a.active).map((a) => ({ id: a.id, number: a.number, name: a.name }));
  let body = ctx.req.method === 'POST' ? ctx.req.query : {};
  let editing = null;
  const editId = Number(ctx.req.query.edit || ctx.req.query.replaces || 0);
  if (editId) {
    let e;
    try { e = await reports.readEntry(s, editId); } catch (err) { if (!err.crm) throw err; return { state: 'empty', statusCode: err.statusCode, message: err.message }; }
    if (outcome.redirect) return { state: 'ok', view: 'books-journal-new', ...outcome, extra: { perms, accounts, rows: ledger.MANUAL_ROWS, closing_date: null, body: {}, editing: null } }; // saved: the old entry is reversed now
    if (e.entry.source_kind !== 'manual' || Number(e.entry.reversal_of_id) || Number(e.entry.locked)) return { state: 'empty', statusCode: 409, message: `Entry #${e.entry.id} cannot be edited here: only a manual entry that is not reversed can be. Open it to see where it came from.` };
    editing = { id: Number(e.entry.id), entry_date: e.entry.entry_date };
    if (ctx.req.method !== 'POST') {
      body = { entry_date: e.entry.entry_date, memo: e.entry.memo };
      e.lines.slice(0, ledger.MANUAL_ROWS).forEach((l, i) => {
        body[`line_account_${i}`] = String(l.account_id); body[`line_basis_${i}`] = l.basis; body[`line_memo_${i}`] = l.memo || '';
        if (Number(l.debit_cents)) body[`line_debit_${i}`] = charts.dollars(l.debit_cents).replace(/,/g, '');
        if (Number(l.credit_cents)) body[`line_credit_${i}`] = charts.dollars(l.credit_cents).replace(/,/g, '');
      });
    }
  }
  return { state: 'ok', view: 'books-journal-new', ...outcome, extra: { perms, accounts, rows: ledger.MANUAL_ROWS, closing_date: settings.closing_date ? new Date(settings.closing_date).toISOString().slice(0, 10) : null, body, editing } };
}, { cost: 'local' });

registerTool('books/close', async (ctx) => {
  const g = await gate(ctx, 'Closing the books');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const outcome = await perform(ctx, perms, {
    'set-closing': { perm: 'books.close', run: (b) => ledger.setClosingDate(s, b), done: 'Closing date saved.' },
  }, `/books/close?project=${s.projectId}`);
  const settings = await charts.settingsRow(s);
  if (!settings) return { ...setupFirst(s.projectId), ...outcome };
  const overrides = await ledger.listOverrides(s);
  return {
    state: 'ok', view: 'books-close', ...outcome,
    tables: [{ title: 'Posts into a closed period', columns: [{ key: 'when', label: 'When' }, { key: 'entry', label: 'Entry' }, { key: 'date', label: 'Entry date' }, { key: 'who', label: 'Who' }, { key: 'reason', label: 'Reason' }, { key: 'open', label: '', kind: 'actions' }],
      rows: overrides.map((o) => ({ when: new Date(o.created_at).toISOString().slice(0, 16).replace('T', ' '), entry: `#${o.journal_id}`, date: new Date(o.entry_date).toISOString().slice(0, 10), who: o.user_name || o.user_email || '', reason: o.reason, actions: [{ label: 'Open', href: `/books/journal-entry?project=${s.projectId}&id=${o.journal_id}` }] })) }],
    extra: { perms, closing_date: settings.closing_date ? new Date(settings.closing_date).toISOString().slice(0, 10) : null },
  };
}, { cost: 'local' });

const reportVm = (title, columns, rows, totals, extra) => ({ state: 'ok', view: 'books-report', tables: [{ title, columns, rows, totals }], extra });

registerTool('books/trial-balance', async (ctx) => {
  const g = await gate(ctx, 'The Trial Balance');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const f = { as_of: iso(ctx.req.query.as_of) || new Date().toISOString().slice(0, 10), basis: await pageBasis(s, ctx.req.query.basis) };
  const tb = await reports.trialBalance(s, { asOf: f.as_of, basis: f.basis });
  return moneyGate(reportVm(`Trial Balance as of ${f.as_of} (${f.basis} basis)`,
    [{ key: 'number', label: 'Number', link: 'href' }, { key: 'name', label: 'Account', link: 'href' }, { key: 'type', label: 'Type' }, { key: 'debit', label: 'Debit $', align: 'right' }, { key: 'credit', label: 'Credit $', align: 'right' }, { key: 'open', label: '', kind: 'actions' }],
    tb.rows.map((r) => { const href = `/books/account?project=${s.projectId}&id=${r.id}&basis=${f.basis}&to=${f.as_of}`; return { href, number: r.number, name: r.name, type: r.type, debit: money$(r.debit_cents), credit: money$(r.credit_cents), actions: [{ label: 'Entries', href }] }; }),
    [{ label: 'Debit $', value: charts.dollars(tb.debit_total) }, { label: 'Credit $', value: charts.dollars(tb.credit_total) }],
    { filters: f, action: '/books/trial-balance' }), perms);
}, { cost: 'local' });

registerTool('books/general-ledger', async (ctx) => {
  const g = await gate(ctx, 'The General Ledger');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const today = new Date().toISOString().slice(0, 10);
  const f = { from: iso(ctx.req.query.from) || `${today.slice(0, 4)}-01-01`, to: iso(ctx.req.query.to) || today, basis: await pageBasis(s, ctx.req.query.basis) };
  f.account_id = ctx.req.query.account_id || null;
  let gl;
  try { gl = await reports.generalLedger(s, { ...f, accountId: f.account_id }); } catch (e) { return reportError(e); }
  const extra = { filters: f, accounts: gl.choices, action: '/books/general-ledger' };
  if (gl.overflow) return {
    state: 'empty', view: 'books-report', statusCode: 422, extra,
    message: 'More than 20,000 lines match. Choose a shorter date range or a single account to see the full ledger.',
  };
  const rows = [];
  for (const a of gl.accounts) {
    rows.push({ account: `${a.account.number} ${a.account.name}`, date: f.from, entry: '', memo: 'Opening balance', debit: '', credit: '', balance: charts.dollars(a.opening_cents) });
    for (const l of a.lines) rows.push({ href: entryHref(s, l.journal_id), account: `${a.account.number} ${a.account.name}`, date: l.entry_date, entry: `#${l.journal_id}`, memo: l.line_memo || l.memo, debit: money$(l.debit_cents), credit: money$(l.credit_cents), balance: charts.dollars(l.balance_cents), actions: [{ label: 'Open', href: entryHref(s, l.journal_id) }] });
  }
  return moneyGate(reportVm(`General Ledger ${f.from} to ${f.to} (${f.basis} basis)`,
    [{ key: 'account', label: 'Account' }, { key: 'date', label: 'Date', link: 'href' }, { key: 'entry', label: 'Entry', link: 'href' }, { key: 'memo', label: 'Memo', link: 'href' }, { key: 'debit', label: 'Debit $', align: 'right' }, { key: 'credit', label: 'Credit $', align: 'right' }, { key: 'balance', label: 'Balance $', align: 'right' }, { key: 'open', label: '', kind: 'actions' }],
    rows, null, extra), perms);
}, { cost: 'local' });

registerTool('books/journal-report', async (ctx) => {
  const g = await gate(ctx, 'The Journal report');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const today = new Date().toISOString().slice(0, 10);
  const f = { from: iso(ctx.req.query.from) || `${today.slice(0, 7)}-01`, to: iso(ctx.req.query.to) || today };
  f.kind = ledger.KINDS.includes(ctx.req.query.kind) ? ctx.req.query.kind : null;
  let result;
  try { result = await reports.journalPage(s, { ...f, page: ctx.req.query.page, detail: true }); } catch (e) { return reportError(e); }
  const list = result.entries;
  const rows = list.flatMap(({ entry, lines }) => lines.map((l) => ({ href: entryHref(s, entry.id), actions: [{ label: 'Open', href: entryHref(s, entry.id) }], date: entry.entry_date, entry: `#${entry.id}`, source: kindLabel(entry), account: `${l.number} ${l.name}`, basis: l.basis, debit: money$(l.debit_cents), credit: money$(l.credit_cents), memo: l.memo || entry.memo })));
  return moneyGate(pagedReport(reportVm(`Journal ${f.from} to ${f.to}`,
    [{ key: 'date', label: 'Date', link: 'href' }, { key: 'entry', label: 'Entry', link: 'href' }, { key: 'source', label: 'Source' }, { key: 'account', label: 'Account' }, { key: 'basis', label: 'Basis' }, { key: 'debit', label: 'Debit $', align: 'right' }, { key: 'credit', label: 'Credit $', align: 'right' }, { key: 'memo', label: 'Memo', link: 'href' }, { key: 'open', label: '', kind: 'actions' }],
    rows, null, { filters: f, kinds: ledger.KINDS, action: '/books/journal-report' }), s, result), perms);
}, { cost: 'local' });

// ---- Books vs Jobs (2026-10-08): per job and in total, the Jobs money pages against the ledger ----
const cents$ = (c) => (c == null ? '' : charts.dollars(c));
registerTool('books/reconcile', async (ctx) => {
  const g = await gate(ctx, 'Books vs Jobs');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const outcome = await perform(ctx, perms, {
    'repost-differences': { perm: 'books.close', run: () => reconcile.repost(s), done: 'Differences reposted.' },
  }, `/books/reconcile?project=${s.projectId}`);
  const settings = await charts.settingsRow(s);
  if (!settings || !settings.backfill_from) return { ...setupFirst(s.projectId), ...outcome };
  const r = await reconcile.reconcile(s);
  const parts = [['billed', 'Billed'], ['collected', 'Collected'], ['costs', 'Costs'], ['bills', 'Bills']];
  const vm = {
    state: 'ok', view: 'books-reconcile', ...outcome,
    kpis: [{ label: 'Books vs Jobs', value: r.verdict }, { label: 'Rows that differ', value: r.differences.length, sub: `${r.repostable} can be reposted, ${r.pre_start} dated before the start${r.excluded ? `, ${r.excluded} removed from Books` : ''}` }, { label: 'Entries on the wrong date', value: r.misdated, sub: r.misdated ? 'Repost differences re-dates them' : 'none' }],
    tables: [
      { title: 'Totals', columns: [{ key: 'measure', label: 'Measure' }, { key: 'jobs', label: 'Jobs $', align: 'right' }, { key: 'books', label: 'Books $', align: 'right' }, { key: 'diff', label: 'Difference $', align: 'right' }, { key: 'verdict', label: 'Verdict' }, { key: 'why', label: 'Why' }],
        rows: r.measures.map((m) => ({ measure: m.label, jobs: cents$(m.jobs), books: cents$(m.books), diff: cents$(m.diff), verdict: m.verdict, why: m.why.join('; ') })) },
      { title: 'Per job', columns: [{ key: 'job', label: 'Job' }, ...parts.flatMap(([k, l]) => [{ key: `${k}_jobs`, label: `${l} (Jobs) $`, align: 'right' }, { key: `${k}_books`, label: `${l} (Books) $`, align: 'right' }]), { key: 'diff', label: 'Difference $', align: 'right' }, { key: 'verdict', label: 'Verdict' }, { key: 'why', label: 'Why' }],
        rows: r.per_job.map((j) => ({ job: j.job_code, ...Object.fromEntries(parts.flatMap(([k]) => [[`${k}_jobs`, cents$(j.jobs[k])], [`${k}_books`, cents$(j.books[k])]])), diff: cents$(j.off_cents), verdict: j.verdict, why: j.why.join('; ') })) },
      { title: 'Rows that differ', columns: [{ key: 'kind', label: 'Record' }, { key: 'job', label: 'Job' }, { key: 'date', label: 'Date' }, { key: 'jobs', label: 'Jobs $', align: 'right' }, { key: 'books', label: 'Books $', align: 'right' }, { key: 'why', label: 'Why' }],
        rows: r.differences.slice(0, 500).map((d) => ({ kind: `${d.kind} #${d.id}`, job: d.job_id ? `#${d.job_id}` : 'no job', date: d.date || '', jobs: cents$(d.jobs_cents), books: cents$(d.books_cents), why: d.why })) },
    ],
    extra: { perms, pid: s.projectId, balanced: r.balanced, verdict: r.verdict, repostable: r.repostable, pre_start: r.pre_start, start: r.start, ar: r.ar, job_profit_outstanding_cents: r.job_profit_outstanding_cents, repost: ctx.req.method === 'POST' ? outcome.result || null : null },
  };
  return moneyGate(vm, perms);
}, { cost: 'local' });

// ---- Record deposit (2026-10-08): payments out of 1050 Undeposited Funds into a bank account ----
registerTool('books/deposit', async (ctx) => {
  const g = await gate(ctx, 'Record deposit');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const may = { mayOverride: !!perms.books_close };
  const outcome = await perform(ctx, perms, {
    'record-deposit': { perm: 'books.edit', run: (b) => deposits.recordDeposit(s, b, may), done: 'Deposit recorded.', to: (r) => entryHref(s, r.id) },
    'deposit-history': { perm: 'books.edit', run: (b) => deposits.depositHistory(s, b, may), done: 'History deposited: each payment on its own date.' },
  }, `/books/deposit?project=${s.projectId}`);
  const settings = await charts.settingsRow(s);
  if (!settings || !settings.backfill_from) return { ...setupFirst(s.projectId), ...outcome };
  const items = await deposits.undeposited(s);
  const banks = (await charts.listAccounts(s)).filter((a) => Number(a.is_bank) && a.type === 'asset' && a.active).map((a) => ({ id: Number(a.id), number: a.number, name: a.name }));
  const total = items.reduce((a, i) => a + i.amount_cents, 0);
  return moneyGate({
    state: 'ok', view: 'books-deposit', ...outcome,
    kpis: [{ label: 'Undeposited payments', value: items.length }, { label: 'Undeposited $', value: `$${charts.dollars(total)}` }],
    extra: { perms, pid: s.projectId, items, banks, default_bank: Number(settings.default_bank_account_id) || (banks[0] && banks[0].id) || null, today: new Date().toISOString().slice(0, 10), payments_to_bank: !!Number(settings.payments_to_bank), closing_date: settings.closing_date ? new Date(settings.closing_date).toISOString().slice(0, 10) : null },
  }, perms);
}, { cost: 'local' });

// ---- Books › Alerts (2026-10-08): what is off in the books, each row with a Fix it link and, where safe, a one-click fix ----
registerTool('books/alerts', async (ctx) => {
  const g = await gate(ctx, 'Books alerts');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const back = `/books/alerts?project=${s.projectId}`;
  const outcome = await perform(ctx, perms, {
    dismiss: { perm: 'books.edit', run: (b) => alerts.dismiss(s, b), done: 'Alert dismissed. It comes back if its amount changes.' },
    undismiss: { perm: 'books.edit', run: (b) => alerts.undismiss(s, b), done: 'Alert shown again.' },
    fix: { perm: 'books.view', run: (b) => alerts.fixOne(s, b, { requirePerm: (p, what) => team.requirePerm(s, p, what) }), done: 'Fixed.' },
  }, back);
  if (!(await charts.settingsRow(s))) return { ...setupFirst(s.projectId), ...outcome };
  const al = await alerts.computeAlerts(s);
  const check = String(ctx.req.query.check || '');
  const shown = alerts.CHECKS[check] ? al.alerts.filter((a) => a.check === check) : al.alerts;
  const hideAmt = (t) => (perms.money_view ? t : String(t).replace(/\$[\d,]+\.\d{2}/g, '$…')); // amounts need money.view
  const row = (a) => ({ key: a.key, severity: a.severity, check: alerts.CHECKS[a.check], what: hideAmt(a.what), amount: a.amount_cents ? charts.dollars(a.amount_cents) : '', amount_cents: a.amount_cents, record: a.record, href: a.href, fix: a.fix ? { label: a.fix.label, perm: a.fix.perm, allowed: !!perms[a.fix.perm.replace('.', '_')] } : null, note: a.dismissed_note || null });
  const vm = {
    state: 'ok', view: 'books-alerts', ...outcome,
    kpis: [{ label: 'Open alerts', value: al.count }, { label: 'High', value: al.counts.high }, { label: 'Medium', value: al.counts.medium }, { label: 'Low', value: al.counts.low }, { label: 'Dismissed', value: al.dismissed.length }],
    tables: [{ title: 'Alerts', columns: [{ key: 'severity', label: 'Severity' }, { key: 'check', label: 'Check' }, { key: 'what', label: 'What' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'record', label: 'Record', link: 'href' }], rows: shown.map(row) }],
    extra: { perms, pid: s.projectId, alerts: shown.map(row), dismissed: al.dismissed.map(row), checks: alerts.CHECKS, by_check: al.by_check, check: alerts.CHECKS[check] ? check : '', count: al.count, counts: al.counts },
  };
  return moneyGate(vm, perms);
}, { cost: 'local' });

// ---- Accounts Receivable and Accounts Payable (company-wide). Mark paid reuses field.markApPaid. ----
// Books PR 5: Accounts Payable is the spec's /books/bills: vendor, due date, approval, Add bill, approve / reject, and
// Mark paid (or refunded) on company expenses too. A bill waiting for approval shows no Mark paid.
function urlOnly(ctx) {
  if (ctx.req.method !== 'POST') return ctx.req.query || {};
  return Object.fromEntries(new URL(String(ctx.req.url || '/'), 'http://rankhub.local').searchParams);
}
function listHref(base, projectId, f) {
  const q = new URLSearchParams({ project: String(projectId) });
  for (const [k, v] of Object.entries(f)) if (v) q.set(k, v);
  return `${base}?${q}`;
}
const KIND_WORD = { ar: 'Job A/R', invoice: 'Invoice', bill: 'Job bill', expense: 'Company expense' };
const APPROVALS = ['pending', 'approved', 'rejected'];
export async function serveOpenItems(ctx, { side, base, perms, scope }) {
  if (!perms.money_view) return team.denied('money.view', side === 'ap' ? 'Accounts payable' : 'Accounts receivable');
  const qy = urlOnly(ctx);
  const filters = {
    state: ['open', 'paid', 'all'].includes(qy.state) ? qy.state : 'open', job: String(qy.job || '').slice(0, 40), party: String(qy.party || '').slice(0, 80), from: iso(qy.from) || '', to: iso(qy.to) || '',
    vendor_id: /^\d{1,18}$/.test(String(qy.vendor_id || '')) ? String(qy.vendor_id) : '', approval: APPROVALS.includes(qy.approval) ? qy.approval : '',
  };
  const back = listHref(base, scope.projectId, filters);
  const inBooks = base.startsWith('/books/');
  const actions = side === 'ap' ? {
    'mark-paid': { perm: 'money.edit', run: (b) => fstore.markApPaid(scope, b), done: 'Payable marked paid.' },
    'mark-unpaid': { perm: 'money.edit', run: (b) => fstore.markApPaid(scope, { ...b, unpaid: '1' }), done: 'Payable marked unpaid.' },
    'mark-expense-paid': { perm: 'money.edit', run: (b) => fstore.markExpensePaid(scope, b), done: 'Company expense marked paid.' },
    'mark-expense-unpaid': { perm: 'money.edit', run: (b) => fstore.markExpensePaid(scope, { ...b, unpaid: '1' }), done: 'Company expense marked not paid.' },
    'approve-bill': { perm: 'books.edit', run: (b) => payables.decide(scope, { bill_kind: b.bill_kind, id: b.id, decision: 'approved', note: b.note }), done: 'Approval recorded.' },
    'reject-bill': { perm: 'books.edit', run: (b) => payables.decide(scope, { bill_kind: b.bill_kind, id: b.id, decision: 'rejected', note: b.note }), done: 'Bill rejected.' },
    'add-bill': { perm: 'money.edit', run: (b) => bills.enterBill(scope, b), done: 'Bill added.' },
  } : {
    'mark-ar-paid': { perm: 'money.edit', run: (b) => fstore.markArPaid(scope, b), done: 'Receivable marked paid.' },
    'mark-ar-unpaid': { perm: 'money.edit', run: (b) => fstore.markArPaid(scope, { ...b, unpaid: '1' }), done: 'Receivable marked unpaid.' },
    'repost-ar': { perm: 'books.close', run: () => backfill.repostFieldAr(scope), done: 'Job A/R lines checked. Only rows with no ledger entry were posted.' },
  };
  const outcome = await perform(ctx, perms, actions, back);
  const today = new Date().toISOString().slice(0, 10);
  const list = await openItems.listOpenItems(scope, side, filters, today);
  const $ = (c) => charts.dollars(c);
  const title = side === 'ap' ? 'Accounts Payable' : 'Accounts Receivable';
  const pid = scope.projectId;
  const rows = list.rows.map((r) => {
    const billHref = inBooks && side === 'ap' ? `/books/bill?project=${pid}&kind=${r.kind === 'expense' ? 'expense' : 'ap'}&id=${r.id}` : null;
    const href = billHref || (r.kind === 'invoice' ? `/crm/payments?project=${pid}&tab=invoices&doc=${r.id}` : r.job_id ? `/field/job?project=${pid}&job=${r.job_id}&tab=${side === 'ap' ? 'ap' : 'ar'}` : `/field/expenses?project=${pid}`);
    const waiting = r.approval === 'pending' || r.approval === 'rejected';
    const canMark = !!perms.money_edit && !waiting && ((side === 'ap' && (r.kind === 'bill' || r.kind === 'expense')) || (side === 'ar' && r.kind === 'ar'));
    return {
      ...r, href, bill_href: billHref, vendor_href: inBooks && r.vendor_id ? `/books/vendor?project=${pid}&id=${r.vendor_id}` : null,
      word: r.bill_kind === 'credit' ? 'Vendor credit' : KIND_WORD[r.kind] || r.kind, amount: $(r.amount_cents), paid: $(r.paid_cents), balance: $(r.balance_cents),
      can_mark: canMark, can_decide: side === 'ap' && !!perms.books_edit && r.approval === 'pending', bill_param: r.kind === 'expense' ? 'expense' : 'ap',
      mark_label: r.bill_kind === 'credit' ? 'Mark refunded' : 'Mark paid',
      mark_action: side === 'ap' ? (r.kind === 'expense' ? 'mark-expense-paid' : 'mark-paid') : 'mark-ar-paid',
      unmark_action: side === 'ap' ? (r.kind === 'expense' ? 'mark-expense-unpaid' : 'mark-unpaid') : 'mark-ar-unpaid',
    };
  });
  const tie = list.tie;
  const diff = tie.books_cents == null ? null : tie.open_cents - tie.books_cents;
  const waitingCount = side === 'ap' ? rows.filter((r) => r.approval === 'pending').length : 0;
  const ap = side === 'ap' && inBooks;
  const [banks, accounts, vendorList, policy] = ap ? await Promise.all([bills.bankAccounts(scope), bills.expenseAccounts(scope), vendorsLib.listVendors(scope, { asOf: today }), payables.approvalPolicy(null, scope)]) : [[], [], { rows: [] }, { on: false }];
  return moneyGate({
    state: 'ok', view: 'books-open-items', ...outcome,
    kpis: [...openItems.BUCKETS.map((b) => ({ label: b.label, value: `$${$(list.aging[b.key])}` })), { label: 'Shown balance', value: `$${$(list.shown_balance_cents)}` }, ...(side === 'ap' ? [{ label: 'To approve', value: waitingCount }] : [])],
    tables: [{
      title,
      columns: [{ key: 'word', label: 'Kind' }, { key: 'job_code', label: 'Job' }, { key: 'party', label: side === 'ap' ? 'Vendor' : 'Customer' }, { key: 'number', label: 'Number' }, { key: 'on_date', label: 'Date' }, { key: 'due_date', label: 'Due' }, { key: 'age', label: 'Age' }, { key: 'bucket_label', label: 'Bucket' }, ...(side === 'ap' ? [{ key: 'approval', label: 'Approval' }] : []), { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'paid', label: 'Paid $', align: 'right' }, { key: 'balance', label: 'Balance $', align: 'right' }],
      rows,
      totals: [{ label: 'Balance $', value: $(list.shown_balance_cents) }],
    }],
    extra: {
      perms, pid, side, title, base, filters, rows, today, can_repost: side === 'ar' && !!perms.books_close,
      can_add: ap && !!perms.money_edit, approval_on: !!policy.on, banks: banks.map((a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` })), accounts: accounts.map((a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` })), vendors: vendorList.rows.map((v) => ({ id: v.id, name: v.name })),
      tie: { ...tie, open: tie.open_cents == null ? null : $(tie.open_cents), books: tie.books_cents == null ? null : $(tie.books_cents), diff: diff == null ? null : $(diff) },
    },
  }, perms);
}
registerTool('books/receivables', async (ctx) => {
  const g = await gate(ctx, 'Accounts receivable');
  if (g.vm) return g.vm;
  return serveOpenItems(ctx, { side: 'ar', base: '/books/receivables', perms: g.perms, scope: g.s });
}, { cost: 'local' });
registerTool('books/payables', async (ctx) => {
  const g = await gate(ctx, 'Accounts payable');
  if (g.vm) return g.vm;
  return serveOpenItems(ctx, { side: 'ap', base: '/books/payables', perms: g.perms, scope: g.s });
}, { cost: 'local' });
