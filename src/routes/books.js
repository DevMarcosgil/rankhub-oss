// src/routes/books.js — the spec's three-segment Books paths ("Routes and screens") as redirects to the tool pages
// (src/tools/books.js; every page is a tool so it is also a REST/MCP tool). Each route: signed in, then
// requireApp('books') (403 locked page, or {error:'app_not_enabled'} for JSON callers; src/entitlements.js).
import { requireApp } from '../entitlements.js';
import { one } from '../db.js';
import { ownedProject } from '../connections.js';
import * as team from '../field/team.js';
import * as charts from '../books/charts.js';
import { packPdf } from '../books/pack.js';
import { statementPdf } from '../books/p7b.js';

const REPORTS = {
  reconcile: 'reconcile', 'trial-balance': 'trial-balance', 'general-ledger': 'general-ledger', journal: 'journal-report',
  // Books PR 3: spec report keys -> tool slugs (src/tools/books-reports.js). budget-vs-actual: Books PR 7a.
  pl: 'profit-loss', 'pl-compare': 'profit-loss-compare', 'pl-by-class': 'profit-loss-by-class', 'pl-by-location': 'profit-loss-by-location', 'pl-by-job': 'profit-loss-by-job',
  'balance-sheet': 'balance-sheet', 'cash-flow': 'cash-flow', 'ar-aging': 'ar-aging', 'ap-aging': 'ap-aging',
  'sales-by-customer': 'sales-by-customer', 'expenses-by-vendor': 'expenses-by-vendor', 'expenses-by-account': 'expenses-by-account',
  mileage: 'mileage', '1099-summary': '1099', // Books PR 6a
  'budget-vs-actual': 'budget-vs-actual', // Books PR 7a
  'marketing-roi': 'marketing-roi', // Books PR 7b
  'inventory-value': 'inventory-value', // Books PR 7b
};

export default async function booksRoutes(app) {
  const auth = async (req, reply) => { if (!req.auth) return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); };
  const pre = { preHandler: [auth, requireApp('books')] };
  const qs = (req, extra = {}) => { const s = new URLSearchParams({ ...req.query, ...extra }).toString(); return s ? `?${s}` : ''; };
  const idOf = (v) => String(Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  app.get('/books/accounts/:id', pre, async (req, reply) => reply.redirect(`/books/account${qs(req, { id: idOf(req.params.id) })}`));
  app.get('/books/journal/new', pre, async (req, reply) => reply.redirect(`/books/journal-new${qs(req)}`));
  app.get('/books/mileage/new', pre, async (req, reply) => reply.redirect(`/books/mileage-new${qs(req)}`)); // Books PR 6a: the phone form
  app.get('/books/budgets/:year', pre, async (req, reply) => reply.redirect(`/books/budgets${qs(req, { year: /^\d{4}$/.test(String(req.params.year)) ? String(req.params.year) : '' })}`)); // Books PR 7a
  app.get('/books/journal/:id', pre, async (req, reply) => reply.redirect(`/books/journal-entry${qs(req, { id: idOf(req.params.id) })}`));
  // Books PR 4: the spec's /books/bank... paths. /books/bank/rules before /books/bank/:id (a static segment wins in
  // Fastify anyway); /books/bank/:id is the bank account's register = the ledger register of its account (cash basis).
  app.get('/books/bank/rules', pre, async (req, reply) => reply.redirect(`/books/bank-rules${qs(req)}`));
  app.get('/books/deposits', pre, async (req, reply) => reply.redirect(`/books/deposit${qs(req)}`));
  // Books PR 5: /books/bills is Accounts Payable; /books/bills/:id opens one bill ("ap-12" / "expense-7"; a bare number is a job bill).
  app.get('/books/bills', pre, async (req, reply) => reply.redirect(`/books/payables${qs(req)}`));
  app.get('/books/bills/:id', pre, async (req, reply) => {
    const m = String(req.params.id).match(/^(?:(ap|expense)-)?(\d{1,18})$/);
    return reply.redirect(`/books/bill${qs(req, { kind: m && m[1] ? m[1] : 'ap', id: m ? m[2] : '0' })}`);
  });
  app.get('/books/vendors/:id', pre, async (req, reply) => reply.redirect(`/books/vendor${qs(req, { id: idOf(req.params.id) })}`));
  app.get('/books/receipts/:id', pre, async (req, reply) => reply.redirect(`/books/receipt${qs(req, { id: idOf(req.params.id) })}`));
  app.get('/books/bank/:id', pre, async (req, reply) => {
    const b = await one('SELECT account_id, project_id FROM books_bank_accounts WHERE id=? AND workspace_id=?', [Number(idOf(req.params.id)), req.auth.workspace.id]);
    if (!b) return reply.code(404).send({ error: 'Bank account not found' });
    return reply.redirect(`/books/account?project=${Number(b.project_id)}&id=${Number(b.account_id)}&basis=cash`);
  });
  for (const [seg, slug] of [['import', 'bank-import'], ['review', 'bank-review'], ['reconcile', 'bank-reconcile']]) {
    app.get(`/books/bank/:id/${seg}`, pre, async (req, reply) => reply.redirect(`/books/${slug}${qs(req, { bank_account_id: idOf(req.params.id) })}`));
  }
  app.get('/books/reports/:key', pre, async (req, reply) => {
    const slug = REPORTS[req.params.key];
    if (!slug) return reply.code(404).send('Unknown report');
    return reply.redirect(`/books/${slug}${qs(req)}`);
  });
  // Books PR 3: the management pack PDF of one book (:id = the project). Needs books.view AND money.view (the pack is all
  // amounts); requireApp('books') comes from pre. ownedProject() returns the first project for a falsy id, so id 0 is refused here.
  app.get('/books/reports/pack/:id.pdf', pre, async (req, reply) => {
    const pid = Number(idOf(req.params.id));
    if (!pid) return reply.code(404).send({ error: 'Book not found' });
    let project = null;
    try { project = await ownedProject(req.auth.workspace.id, pid); } catch { project = null; }
    if (!project) return reply.code(404).send({ error: 'Book not found' });
    const s = { workspaceId: req.auth.workspace.id, projectId: Number(project.id), userId: req.auth.user.id };
    const perms = await team.permFlags(s);
    if (!perms.books_view || !perms.money_view) return reply.code(403).send({ error: 'The management pack needs the "books.view" and "money.view" permissions. Ask the workspace owner to change your role on Team.' });
    const st = await charts.settingsRow(s);
    if (!st || !st.backfill_from) return reply.code(409).send({ error: 'Start this book first (Books > Settings).' });
    const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    const t = new Date().toISOString().slice(0, 10);
    const from = day(req.query.from) || `${t.slice(0, 4)}-01-01`; const to = day(req.query.to) || t;
    if (from > to) return reply.code(400).send({ error: 'The start date is after the end date' });
    const basis = charts.namedBasis(req.query.basis) || await charts.accountingBasis(s);
    const bytes = await packPdf(s, { from, to, basis, bookName: project.name || project.domain || `Project ${project.id}` });
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="Management-pack-${project.id}-${from}-to-${to}.pdf"`).header('Cache-Control', 'private, no-store').send(Buffer.from(bytes));
  });
  // Books PR 7b: statement snapshots are project-scoped private PDFs; generation never sends them to a customer.
  app.get('/books/statements/:id.pdf', pre, async (req, reply) => {
    const pid = Number(idOf(req.query.project)); const statementId = Number(idOf(req.params.id));
    if (!pid || !statementId) return reply.code(404).send({ error: 'Statement not found' });
    let project = null;
    try { project = await ownedProject(req.auth.workspace.id, pid); } catch { project = null; }
    if (!project) return reply.code(404).send({ error: 'Statement not found' });
    const s = { workspaceId: req.auth.workspace.id, projectId: Number(project.id), userId: req.auth.user.id };
    const perms = await team.permFlags(s);
    if (!perms.books_view || !perms.money_view) return reply.code(403).send({ error: 'Customer statements need the "books.view" and "money.view" permissions. Ask the workspace owner to change your role on Team.' });
    const pdf = await statementPdf(s, statementId);
    const filename = pdf.filename.replace(/[\r\n"\\]/g, '-');
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="${filename}"`).header('Cache-Control', 'private, no-store').send(Buffer.from(pdf.bytes));
  });
}
