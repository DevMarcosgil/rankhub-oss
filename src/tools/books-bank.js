// src/tools/books-bank.js — Books PR 4 pages: bank accounts, import, review queue, rules, reconcile (spec "Routes and
// screens" /books/bank...). Same gate as the other Books pages (src/tools/books.js gate / perform) plus money.view on
// every page here: a bank line IS an amount. Writes name their permission:
//   books.edit   add a bank account, import (and delete an unreviewed import), Match, Add, Exclude, Undo, rules, start a reconciliation and tick lines
//   money.edit   also needed to Match a line to a job bill or company expense (it marks that payable paid); an
//                assigned-only role sees and pays bills of its own jobs only (src/books/bank-review.js)
//   books.close  finish or undo a reconciliation, finish with an adjustment, turn auto_add on, post into a closed period,
//                turn the Bank Feed sheet tab on or off (its sheet edits are applied with that person's permissions)
// Nothing on these pages posts without a click. The import preview, the rule test and the proposals only read.
// Bank spending (books/bank-spending) only reads: totals in / out, top payees, by category, month and bank (src/books/bank-analysis.js).
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as charts from '../books/charts.js';
import { gate, perform } from './books.js';
import * as accounts from '../books/bank-accounts.js';
import * as imp from '../books/bank-import.js';
import * as rules from '../books/bank-rules.js';
import * as review from '../books/bank-review.js';
import * as rec from '../books/bank-reconcile.js';
import * as analysis from '../books/bank-analysis.js';
import * as feed from '../books/bank-sheet.js';
import { rangeOf } from './books-reports.js';

const SETUP = (pid) => ({ state: 'empty', message: 'This book has no chart of accounts yet. Set it up on Books › Settings.', actions: [{ label: 'Set up this book', href: `/books/settings?project=${pid}` }] });
async function bankGate(ctx, what) {
  const g = await gate(ctx, what);
  if (g.vm) return g;
  if (!g.perms.money_view) return { vm: team.denied('money.view', what) };
  if (!(await charts.settingsRow(g.s))) return { vm: SETUP(g.s.projectId) };
  return g;
}
const cents = (c) => (c == null ? '' : charts.dollars(c));
const closing = async (s) => { const st = await charts.settingsRow(s); return st?.closing_date ? new Date(st.closing_date).toISOString().slice(0, 10) : null; };
const READ_STEPS = { 'bank-import': ['preview'], 'bank-rules': ['test-rule'] };
// A read-only POST step (import preview, rule test): no redirect, its result renders on the same page. It must be
// checked BEFORE perform(), which answers 400 "Unknown action" for a name outside its table.
async function readStep(ctx, perms, name, perm, fn) {
  if (ctx.req.method !== 'POST' || String(ctx.req.query.action || '') !== name) return null;
  if (!perms[perm.replace('.', '_')]) {
    const msg = `This needs the "${perm}" permission (${team.PERMISSION_LABELS[perm]}). Ask the workspace owner to change your role on Team.`;
    return { statusCode: 403, flash: msg, error: msg };
  }
  try { return { result: await fn(ctx.req.query) }; } catch (e) { if (!e.crm) throw e; return { statusCode: e.statusCode, flash: e.message, error: e.message }; }
}
const isReadStep = (ctx, slug) => ctx.req.method === 'POST' && (READ_STEPS[slug] || []).includes(String(ctx.req.query.action || ''));
const bankChoice = (list, raw) => { const n = Number(raw); return list.find((b) => b.id === n) || list.find((b) => b.active) || list[0] || null; };
const head = (pid, active) => ({ title: 'Bank', tabs: [['bank', 'Accounts'], ['bank-import', 'Import'], ['bank-review', 'Review'], ['bank-rules', 'Rules'], ['bank-reconcile', 'Reconcile']].map(([slug, label]) => ({ label, href: `/books/${slug}?project=${pid}`, active: slug === active })), actions: [] });
const errOf = (step) => (step && step.error ? { statusCode: step.statusCode, flash: step.flash, error: step.error } : {});

registerTool('books/bank', async (ctx) => {
  const g = await bankGate(ctx, 'Bank accounts');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const outcome = await perform(ctx, perms, {
    'add-bank-account': { perm: 'books.edit', run: (b) => accounts.createBankAccount(s, b), done: 'Bank account added.' },
    'update-bank-account': { perm: 'books.edit', run: (b) => accounts.updateBankAccount(s, b), done: 'Saved.' },
    // Bank Feed (migration 233): a RankHub-owned tab per bank account in the project's Google Sheet, synced both ways.
    'sheet-enable': { perm: 'books.close', run: async (b) => { const r = await feed.enableFeed(s, b); return { ...r, sync: await feed.syncNow(s, r.bank_account_id) }; }, done: 'Bank Feed turned on. The tab is written now and kept in sync every minute.' },
    'sheet-disable': { perm: 'books.close', run: (b) => feed.disableFeed(s, b), done: 'Bank Feed turned off. The tab stays in the sheet; nothing is read or written.' },
    'sheet-sync': { perm: 'books.edit', run: (b) => feed.syncNow(s, b.bank_account_id), done: 'Bank Feed synced.' },
  }, `/books/bank?project=${s.projectId}`);
  const list = await accounts.listBankAccounts(s);
  const free = await accounts.unregisteredBankLedgerAccounts(s);
  return {
    state: 'ok', view: 'books-bank', head: head(s.projectId, 'bank'), ...outcome,
    kpis: [{ label: 'Bank accounts', value: list.filter((a) => a.active).length }, { label: 'Lines to review', value: list.reduce((n, a) => n + a.new_count, 0) }],
    tables: [{ title: 'Bank accounts', columns: [{ key: 'name', label: 'Name' }, { key: 'kind', label: 'Kind' }, { key: 'account', label: 'Ledger account' }, { key: 'balance', label: 'Ledger balance $', align: 'right' }, { key: 'to_review', label: 'To review' }, { key: 'reconciled', label: 'Reconciled through' }],
      rows: list.map((a) => ({ name: a.name, kind: a.kind, account: `${a.account_number} ${a.account_name}`, balance: cents(a.ledger_balance_cents), to_review: a.new_count, reconciled: a.reconciled_through || '' })) }],
    extra: { perms, pid: s.projectId, accounts: list, free, kinds: accounts.KINDS, sheets: await feed.feedStatus(s) },
  };
}, { cost: 'local' });

registerTool('books/bank-import', async (ctx) => {
  const g = await bankGate(ctx, 'Bank import');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const list = await accounts.listBankAccounts(s);
  const q0 = ctx.req.query;
  const bank = bankChoice(list, q0.bank_account_id);
  const back = `/books/bank-review?project=${s.projectId}${bank ? `&bank_account_id=${bank.id}` : ''}`;
  // The statement's format travels as statement_format: the page's own ?format= is json / csv / print (src/app.js), so
  // a body field named format would turn a JSON preview into an HTML page and a plain commit into 'Format is csv or ofx'.
  const stmt = (b) => ({ ...b, format: ['csv', 'ofx'].includes(b.statement_format) ? b.statement_format : 'auto' });
  const step = isReadStep(ctx, 'bank-import') ? await readStep(ctx, perms, 'preview', 'books.edit', (b) => imp.previewImport(s, stmt(b))) : null;
  const outcome = step ? {} : await perform(ctx, perms, {
    commit: { perm: 'books.edit', run: (b) => imp.commitImport(s, stmt(b)), done: 'Imported. Nothing is posted until you review the lines.', to: (r) => `/books/bank-review?project=${s.projectId}&bank_account_id=${r.bank_account_id}` },
    'delete-import': { perm: 'books.edit', run: (b) => imp.deleteImport(s, b), done: 'Import deleted with its lines. Nothing was posted or reversed; import the file again.', to: (r) => `/books/bank-import?project=${s.projectId}&bank_account_id=${r.bank_account_id}` },
  }, back);
  const preview = step?.result || null;
  const history = bank ? await imp.listImports(s, bank.id) : [];
  const keep = !!(preview || step?.error || outcome.error);
  return {
    state: 'ok', view: 'books-bank-import', head: head(s.projectId, 'bank-import'), ...outcome, ...errOf(step),
    extra: { perms, pid: s.projectId, accounts: list, bank_id: bank ? bank.id : null, preview, history, max_kb: Math.round(imp.MAX_TEXT_BYTES / 1000),
      form: { text: keep ? String(q0.text || '') : '', format: ['csv', 'ofx'].includes(q0.statement_format) ? q0.statement_format : 'auto', filename: String(q0.filename || '').slice(0, 255), has_header: String(q0.has_header ?? '1'), map_date_format: ['mdy', 'dmy', 'ymd'].includes(q0.map_date_format) ? q0.map_date_format : 'auto', map_flip: String(q0.map_flip || '') === '1' ? '1' : '' } },
  };
}, { cost: 'local' });

registerTool('books/bank-review', async (ctx) => {
  const g = await bankGate(ctx, 'Bank review');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const list = await accounts.listBankAccounts(s);
  const bank = bankChoice(list, ctx.req.query.bank_account_id);
  if (!bank) return { state: 'ok', view: 'books-bank-review', head: head(s.projectId, 'bank-review'), extra: { perms, pid: s.projectId, accounts: list, queue: null } };
  const may = { mayOverride: !!perms.books_close };
  const status = ['new', 'matched', 'added', 'excluded', 'all'].includes(ctx.req.query.status) ? ctx.req.query.status : 'new';
  const back = `/books/bank-review?project=${s.projectId}&bank_account_id=${bank.id}&status=${status}`;
  const outcome = await perform(ctx, perms, {
    match: { perm: 'books.edit', run: (b) => review.matchLine(s, b, may), done: 'Matched.' },
    add: { perm: 'books.edit', run: (b) => review.addLine(s, b, may), done: 'Added to the books.' },
    exclude: { perm: 'books.edit', run: (b) => review.excludeLine(s, b), done: 'Excluded. Nothing was posted.' },
    note: { perm: 'books.edit', run: (b) => review.noteLine(s, b), done: 'Note saved. Nothing was posted.' },
    undo: { perm: 'books.edit', run: (b) => review.undoLine(s, b, may), done: 'Back to New.' },
    'apply-rules': { perm: 'books.edit', run: (b) => rules.applyRules(s, { ...b, bank_account_id: bank.id }), done: 'Rule suggestions refreshed. Nothing was posted.' },
  }, back);
  const queue = await review.reviewQueue(s, { bank_account_id: bank.id, status, limit: 50, offset: ctx.req.query.offset });
  const cat = (await charts.listAccounts(s)).filter((a) => a.active && !rules.BLOCKED_TARGETS.includes(a.detail_type) && a.id !== Number(bank.account_id)).map((a) => ({ id: a.id, number: a.number, name: a.name, type: a.type }));
  return {
    state: 'ok', view: 'books-bank-review', head: head(s.projectId, 'bank-review'), ...outcome,
    kpis: [{ label: 'To review', value: queue.counts.new || 0 }, { label: 'Matched', value: queue.counts.matched || 0 }, { label: 'Added', value: queue.counts.added || 0 }, { label: 'Excluded', value: queue.counts.excluded || 0 }],
    tables: [{ title: `${bank.name}: ${queue.status} lines`, columns: [{ key: 'date', label: 'Date' }, { key: 'payee', label: 'Payee' }, { key: 'memo', label: 'Memo' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'status', label: 'Status' }, { key: 'kind', label: 'How' }, { key: 'note', label: 'Note' }],
      rows: queue.rows.map((r) => ({ date: r.posted_on, payee: r.payee, memo: r.memo, amount: cents(r.amount_cents), status: r.status, kind: r.match_kind, note: r.note })) }],
    extra: { perms, pid: s.projectId, accounts: list, queue, category_accounts: cat, closing_date: await closing(s), entry_base: `/books/journal-entry?project=${s.projectId}&id=` },
  };
}, { cost: 'local' });

registerTool('books/bank-rules', async (ctx) => {
  const g = await bankGate(ctx, 'Bank rules');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const back = `/books/bank-rules?project=${s.projectId}`;
  const mayAutoAdd = !!perms.books_close;
  const step = isReadStep(ctx, 'bank-rules') ? await readStep(ctx, perms, 'test-rule', 'books.edit', (b) => rules.testRule(s, b)) : null;
  const outcome = step ? {} : await perform(ctx, perms, {
    'save-rule': { perm: 'books.edit', run: (b) => rules.saveRule(s, b, { mayAutoAdd }), done: 'Rule saved. It suggests a category; nothing is posted unless auto-add is on.' },
    'delete-rule': { perm: 'books.edit', run: (b) => rules.deleteRule(s, b), done: 'Rule deleted.' },
    'apply-rules': { perm: 'books.edit', run: (b) => rules.applyRules(s, b), done: 'Suggestions refreshed on the new lines. Nothing was posted.' },
  }, back);
  const list = await rules.listRules(s);
  const bankList = await accounts.listBankAccounts(s);
  const cat = (await charts.listAccounts(s)).filter((a) => a.active && !rules.BLOCKED_TARGETS.includes(a.detail_type)).map((a) => ({ id: a.id, number: a.number, name: a.name }));
  const edit = Number(ctx.req.query.edit) ? list.find((r) => r.id === Number(ctx.req.query.edit)) || null : null;
  const q0 = ctx.req.query;
  const form = ctx.req.method === 'POST' && (step || outcome.error) ? { id: q0.id, name: q0.name, contains: q0.contains, direction: q0.direction, amount_min: q0.amount_min, amount_max: q0.amount_max, account_id: q0.account_id, bank_account_id: q0.bank_account_id, priority: q0.priority, auto_add: q0.auto_add } : null;
  return {
    state: 'ok', view: 'books-bank-rules', head: head(s.projectId, 'bank-rules'), ...outcome, ...errOf(step),
    kpis: [{ label: 'Rules', value: list.filter((r) => r.active).length }, { label: 'Auto-add rules', value: list.filter((r) => r.active && r.auto_add).length }],
    tables: [{ title: 'Rules', columns: [{ key: 'priority', label: 'Priority' }, { key: 'name', label: 'Name' }, { key: 'contains', label: 'Text' }, { key: 'direction', label: 'Direction' }, { key: 'account', label: 'Category' }, { key: 'bank', label: 'Bank' }, { key: 'auto', label: 'Auto-add' }],
      rows: list.map((r) => ({ priority: r.priority, name: r.name, contains: r.contains, direction: r.direction, account: `${r.account_number} ${r.account_name}`, bank: r.bank_name || 'all', auto: r.auto_add ? 'yes' : '' })) }],
    extra: { perms, pid: s.projectId, rules: list, banks: bankList, categories: cat, edit, test: step?.result || null, form, test_days: rules.TEST_DAYS, may_auto_add: mayAutoAdd },
  };
}, { cost: 'local' });

registerTool('books/bank-reconcile', async (ctx) => {
  const g = await bankGate(ctx, 'Reconcile');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const list = await accounts.listBankAccounts(s);
  const bank = bankChoice(list, ctx.req.query.bank_account_id);
  if (!bank) return { state: 'ok', view: 'books-bank-reconcile', head: head(s.projectId, 'bank-reconcile'), extra: { perms, pid: s.projectId, accounts: list, v: null } };
  const back = `/books/bank-reconcile?project=${s.projectId}&bank_account_id=${bank.id}`;
  const outcome = await perform(ctx, perms, {
    start: { perm: 'books.edit', run: (b) => rec.startReconciliation(s, { ...b, bank_account_id: bank.id }), done: 'Reconciliation started. Tick what cleared.' },
    tick: { perm: 'books.edit', run: (b) => rec.setTicks(s, b), done: 'Ticks saved.' },
    finish: { perm: 'books.close', run: (b) => rec.finishReconciliation(s, b, { mayAdjust: !!perms.books_close, mayOverride: !!perms.books_close }), done: 'Reconciled. The cleared lines are locked.' },
    undo: { perm: 'books.close', run: (b) => rec.undoReconciliation(s, b, { mayOverride: !!perms.books_close }), done: 'Reconciliation undone. Its lines are free again.' },
  }, back);
  const v = await rec.reconcileView(s, { bank_account_id: bank.id, reconciliation_id: ctx.req.query.reconciliation_id });
  return {
    state: 'ok', view: 'books-bank-reconcile', head: head(s.projectId, 'bank-reconcile'), ...outcome,
    kpis: v.rec ? [{ label: 'Statement ending balance', value: `$${cents(v.rec.ending_balance_cents)}` }, { label: 'Cleared balance', value: `$${cents(v.rec.cleared_cents)}` }, { label: 'Difference', value: `$${cents(v.rec.difference_cents)}`, sub: v.rec.balanced ? 'zero: ready to finish' : 'must be exactly 0.00' }] : [],
    tables: [{ title: 'Lines to clear', columns: [{ key: 'date', label: 'Date' }, { key: 'source', label: 'Source' }, { key: 'memo', label: 'Memo' }, { key: 'bank', label: 'Bank line' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'cleared', label: 'Cleared' }],
      rows: (v.lines || []).map((l) => ({ date: l.date, source: l.source, memo: l.memo, bank: l.bank_payee, amount: cents(l.amount_cents), cleared: l.ticked ? 'yes' : '' })) }],
    extra: { perms, pid: s.projectId, accounts: list, bank, v, closing_date: await closing(s), today: new Date().toISOString().slice(0, 10), entry_base: `/books/journal-entry?project=${s.projectId}&id=` },
  };
}, { cost: 'local' });

// Bank spending: the imported lines of a date range summed by payee, category, month and bank. Reads only (a POST is
// treated as a GET: there are no buttons). from / to YYYY-MM-DD (default Jan 1 to today), bank_account_id (blank = every
// bank account of the book), top (payees listed, 1-100, default 10), include_excluded=1 to count excluded lines too.
registerTool('books/bank-spending', async (ctx) => {
  const g = await bankGate(ctx, 'Bank spending');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  const qy = ctx.req.query;
  const f = rangeOf(qy);
  const list = await accounts.listBankAccounts(s);
  const bank = Number(qy.bank_account_id) ? list.find((b) => b.id === Number(qy.bank_account_id)) : null;
  if (Number(qy.bank_account_id) && !bank) return { state: 'error', statusCode: 404, message: 'Bank account not found in this book', error: 'Bank account not found in this book' };
  const withExcluded = ['1', 'true', 'on', 'yes'].includes(String(qy.include_excluded || '').toLowerCase());
  const loaded = await analysis.loadLines(s, { ...f, bank_account_id: bank ? bank.id : 0, include_excluded: withExcluded });
  const sum = analysis.summarize(loaded.rows, { top: qy.top });
  const money = [{ key: 'in', label: 'Money in $', align: 'right' }, { key: 'out', label: 'Money out $', align: 'right' }, { key: 'net', label: 'Net $', align: 'right' }];
  const m = (r) => ({ lines: r.lines, in: cents(r.in_cents), out: cents(r.out_cents), net: cents(r.net_cents) });
  const scopeLabel = bank ? bank.name : 'all bank accounts';
  return {
    state: 'ok',
    kpis: [{ label: 'Lines', value: sum.totals.lines }, { label: 'Money in', value: `$${cents(sum.totals.in_cents)}` }, { label: 'Money out', value: `$${cents(sum.totals.out_cents)}` }, { label: 'Net', value: `$${cents(sum.totals.net_cents)}` }],
    tables: [
      { title: `Top payees by money out, ${f.from} to ${f.to} (${scopeLabel})`, columns: [{ key: 'payee', label: 'Payee' }, { key: 'lines', label: 'Lines', align: 'right' }, ...money], rows: sum.top_payees.map((r) => ({ payee: r.payee, ...m(r) })) },
      { title: 'By category', columns: [{ key: 'account', label: 'Category account' }, { key: 'source', label: 'From' }, { key: 'lines', label: 'Lines', align: 'right' }, ...money], rows: sum.by_account.map((r) => ({ account: r.account, source: r.source === 'none' ? '' : r.source, ...m(r) })), note: 'posted = the entry that settled the line (Add or Match); suggested = a rule on a line still to review.' },
      { title: 'By month', columns: [{ key: 'month', label: 'Month' }, { key: 'lines', label: 'Lines', align: 'right' }, ...money], rows: sum.by_month.map((r) => ({ month: r.month, ...m(r) })) },
      { title: 'By bank account', columns: [{ key: 'bank', label: 'Bank account' }, { key: 'lines', label: 'Lines', align: 'right' }, ...money], rows: sum.by_bank.map((r) => ({ bank: r.bank, ...m(r) })) },
    ],
    extra: { perms, pid: s.projectId, accounts: list, filters: { ...f, bank_account_id: bank ? bank.id : null, include_excluded: withExcluded, top: sum.top }, truncated: loaded.truncated, analysis: sum },
  };
}, { cost: 'local' });
