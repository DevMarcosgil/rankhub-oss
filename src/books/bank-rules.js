// src/books/bank-rules.js — Books PR 4: categorisation rules for imported bank lines (migration 225, books_bank_rules).
// A rule SUGGESTS an account for a line (rule_id on the line). It never matches and never changes a line's status.
// The one way a rule posts is auto_add=1, which only a books.close holder may set: at import, a matching line is added
// through the same code as the Add button (src/books/bank-review.js addInTx). auto_add=0 (the default) posts nothing.
//   The first active rule that matches wins; rules are ordered by priority (lowest number first), then id.
//   A rule matches a line when: it is for this bank account or for all of them (bank_account_id 0); the direction fits
//   (in = money in, out = money out, any); the text appears in payee + memo (case-insensitive substring, never a regex or
//   a LIKE pattern); and the absolute amount is inside [min, max] (max 0 = no upper bound).
//   testRule() is the 90-day dry run: what the rule would have caught, and which saved rule would still win.
import { q, one } from '../db.js';
import { tx, fail, activity, idOf, str } from '../crm/store.js';
import { parseAmountCents, BankParseError } from './bank-parse.js';
import { todayIso } from './ledger.js';

const reader = { all: q, get: one };
export const DIRECTIONS = ['in', 'out', 'any'];
export const TEST_DAYS = 90;
const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const yes = (v) => ['1', 'true', 'on', 'yes'].includes(String(v ?? '').toLowerCase());
// Accounts a rule (and the Add form) may not target: their balances belong to the sub-ledgers (invoices, bills, deposits).
export const BLOCKED_TARGETS = ['accounts_receivable', 'accounts_payable', 'undeposited_funds'];

export function ruleMatches(rule, line) {
  if (!Number(rule.active)) return false;
  if (Number(rule.bank_account_id) && Number(rule.bank_account_id) !== Number(line.bank_account_id)) return false;
  const amt = Number(line.amount_cents);
  if (rule.direction === 'in' && !(amt > 0)) return false;
  if (rule.direction === 'out' && !(amt < 0)) return false;
  const abs = Math.abs(amt);
  if (Number(rule.amount_min_cents) && abs < Number(rule.amount_min_cents)) return false;
  if (Number(rule.amount_max_cents) && abs > Number(rule.amount_max_cents)) return false;
  const needle = String(rule.contains || '').trim().toLowerCase();
  if (needle && !`${line.payee || ''} ${line.memo || ''}`.toLowerCase().includes(needle)) return false;
  return true;
}
export const byPriority = (a, b) => Number(a.priority) - Number(b.priority) || Number(a.id) - Number(b.id);
export function firstMatch(rules, line) { return [...rules].sort(byPriority).find((r) => ruleMatches(r, line)) || null; }

export async function activeRules(scope, db = reader) {
  return db.all('SELECT * FROM books_bank_rules WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY priority, id', [scope.workspaceId, scope.projectId]);
}

const dollarsToCents = (v, label) => {
  const s = String(v ?? '').trim();
  if (!s) return 0;
  try { const c = parseAmountCents(s); if (c < 0n) fail(400, `${label} cannot be negative`); return Number(c); } catch (e) { if (e instanceof BankParseError) fail(400, `${label}: ${e.message}`); throw e; }
};

// Validates and normalises a rule from a form. Reads only. auto_add=1 needs mayAutoAdd (books.close): an owner-only switch.
export async function cleanRule(db, scope, input, { mayAutoAdd = false } = {}) {
  const direction = DIRECTIONS.includes(input.direction) ? input.direction : 'any';
  const contains = str(input.contains, { max: 120, label: 'Text to look for' });
  const min = dollarsToCents(input.amount_min, 'Smallest amount'); const max = dollarsToCents(input.amount_max, 'Largest amount');
  if (!contains && !min && !max) fail(400, 'A rule needs some text to look for or an amount range, or it would catch every line');
  if (max && min > max) fail(400, 'The smallest amount is more than the largest');
  const accountId = idOf(input.account_id, 'Category account');
  const acct = await db.get('SELECT id, active, detail_type, is_bank FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=?', [accountId, scope.workspaceId, scope.projectId]);
  if (!acct) fail(400, 'That category account is not in this book');
  if (!Number(acct.active)) fail(409, 'That category account is inactive');
  if (BLOCKED_TARGETS.includes(acct.detail_type)) fail(400, 'Receivables, payables and undeposited funds are settled by matching an invoice, bill or deposit, not by a rule');
  let bank = 0;
  if (Number(input.bank_account_id)) {
    const b = await db.get('SELECT id, account_id FROM books_bank_accounts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.bank_account_id, 'Bank account'), scope.workspaceId, scope.projectId]);
    if (!b) fail(400, 'That bank account is not in this book');
    if (Number(b.account_id) === accountId) fail(400, 'A rule cannot categorise a bank account to itself');
    bank = Number(b.id);
  }
  let contact = 0; let job = 0;
  if (Number(input.contact_id)) { const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.contact_id, 'Customer'), scope.workspaceId, scope.projectId]); if (!c) fail(400, 'That customer is not in this book'); contact = Number(c.id); }
  if (Number(input.job_id)) { const j = await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.job_id, 'Job'), scope.workspaceId, scope.projectId]); if (!j) fail(400, 'That job is not in this book'); job = Number(j.id); }
  const priority = Number(input.priority === undefined || input.priority === '' ? 100 : input.priority);
  if (!Number.isInteger(priority) || priority < 1 || priority > 9999) fail(400, 'Priority is a whole number from 1 (first) to 9999');
  const autoAdd = yes(input.auto_add) ? 1 : 0;
  if (autoAdd && !mayAutoAdd) fail(403, 'Only an owner (books.close) can turn on auto-add: it posts entries without a click');
  return { bank_account_id: bank, name: str(input.name, { max: 120, label: 'Name' }) || contains || 'Rule', direction, contains, amount_min_cents: min, amount_max_cents: max, account_id: accountId, contact_id: contact, job_id: job, auto_add: autoAdd, priority, active: input.active === undefined ? 1 : (yes(input.active) ? 1 : 0) };
}

export async function listRules(scope, db = reader) {
  const rows = await db.all(`SELECT r.*, a.number AS account_number, a.name AS account_name, b.name AS bank_name,
      (SELECT COUNT(*) FROM books_bank_lines l WHERE l.project_id=r.project_id AND l.rule_id=r.id AND l.status='new') AS open_lines
    FROM books_bank_rules r JOIN books_accounts a ON a.id=r.account_id LEFT JOIN books_bank_accounts b ON b.id=r.bank_account_id
    WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.priority, r.id`, [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), active: !!Number(r.active), auto_add: !!Number(r.auto_add), priority: Number(r.priority), amount_min_cents: Number(r.amount_min_cents), amount_max_cents: Number(r.amount_max_cents), bank_account_id: Number(r.bank_account_id), account_id: Number(r.account_id), contact_id: Number(r.contact_id), job_id: Number(r.job_id), open_lines: Number(r.open_lines) }));
}

export async function saveRule(scope, input, { mayAutoAdd = false } = {}) {
  return tx(async (db) => {
    const c = await cleanRule(db, scope, input, { mayAutoAdd });
    const id = Number(input.id || 0);
    if (id) {
      const cur = await db.get('SELECT id FROM books_bank_rules WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
      if (!cur) fail(404, 'Rule not found');
      await db.run('UPDATE books_bank_rules SET bank_account_id=?, name=?, direction=?, contains=?, amount_min_cents=?, amount_max_cents=?, account_id=?, contact_id=?, job_id=?, auto_add=?, priority=?, active=? WHERE id=? AND project_id=?',
        [c.bank_account_id, c.name, c.direction, c.contains, c.amount_min_cents, c.amount_max_cents, c.account_id, c.contact_id, c.job_id, c.auto_add, c.priority, c.active, id, scope.projectId]);
      await activity(db, scope, 'books.bank.rule.updated', id, `rule ${c.name} (priority ${c.priority}${c.auto_add ? ', auto-add' : ''})`);
      return { id };
    }
    const r = await db.run('INSERT INTO books_bank_rules (workspace_id, project_id, bank_account_id, name, direction, contains, amount_min_cents, amount_max_cents, account_id, contact_id, job_id, auto_add, priority, active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, c.bank_account_id, c.name, c.direction, c.contains, c.amount_min_cents, c.amount_max_cents, c.account_id, c.contact_id, c.job_id, c.auto_add, c.priority, c.active]);
    await activity(db, scope, 'books.bank.rule.added', Number(r.insertId), `rule ${c.name} (priority ${c.priority}${c.auto_add ? ', auto-add' : ''})`);
    return { id: Number(r.insertId) };
  });
}
export async function deleteRule(scope, input) {
  return tx(async (db) => {
    const id = idOf(input.id ?? input.rule_id, 'Rule');
    const cur = await db.get('SELECT id, name FROM books_bank_rules WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Rule not found');
    await db.run('DELETE FROM books_bank_rules WHERE id=? AND project_id=?', [id, scope.projectId]);
    await db.run("UPDATE books_bank_lines SET rule_id=0 WHERE project_id=? AND rule_id=? AND status='new'", [scope.projectId, id]); // lines already added keep their history
    await activity(db, scope, 'books.bank.rule.deleted', id, `rule ${cur.name} deleted`);
    return { id };
  });
}

// Re-suggests a rule for every NEW line of a bank account (or all). Only rule_id changes; nothing posts.
export async function applyRules(scope, input = {}, db0 = null) {
  const run = async (db) => {
    const rules = await activeRules(scope, db);
    const params = [scope.workspaceId, scope.projectId]; let where = "workspace_id=? AND project_id=? AND status='new'";
    if (Number(input.bank_account_id)) { where += ' AND bank_account_id=?'; params.push(Number(input.bank_account_id)); }
    const lines = await db.all(`SELECT id, bank_account_id, amount_cents, payee, memo, rule_id FROM books_bank_lines WHERE ${where} ORDER BY id LIMIT 20000`, params);
    let changed = 0;
    for (const l of lines) {
      const hit = firstMatch(rules, l); const want = hit ? Number(hit.id) : 0;
      if (want !== Number(l.rule_id)) { await db.run("UPDATE books_bank_lines SET rule_id=? WHERE id=? AND project_id=? AND status='new'", [want, l.id, scope.projectId]); changed += 1; }
    }
    return { checked: lines.length, changed };
  };
  return db0 ? run(db0) : tx(run);
}

// The 90-day dry run. input = the same fields as a saved rule (plus id when editing one). Reads only, writes nothing.
export async function testRule(scope, input, { today = todayIso() } = {}) {
  const db = reader;
  const c = await cleanRule(db, scope, input, { mayAutoAdd: true }); // a dry run may describe auto-add; saving it still needs books.close
  const id = Number(input.id || 0);
  const from = new Date(Date.parse(`${today}T12:00:00Z`) - TEST_DAYS * 86400000).toISOString().slice(0, 10);
  const saved = (await activeRules(scope, db)).filter((r) => Number(r.id) !== id);
  const candidate = { ...c, id: id || 2147483647, active: 1 };
  const params = [scope.workspaceId, scope.projectId, from, today]; let where = 'l.workspace_id=? AND l.project_id=? AND l.posted_on>=? AND l.posted_on<=?';
  if (c.bank_account_id) { where += ' AND l.bank_account_id=?'; params.push(c.bank_account_id); }
  const lines = await db.all(`SELECT l.id, l.bank_account_id, l.posted_on, l.amount_cents, l.payee, l.memo, l.status FROM books_bank_lines l WHERE ${where} ORDER BY l.posted_on DESC, l.id DESC LIMIT 5000`, params);
  const names = new Map(saved.map((r) => [Number(r.id), r.name]));
  const matches = [];
  for (const l of lines) {
    if (!ruleMatches(candidate, l)) continue;
    const winner = firstMatch([...saved, candidate], l);
    const wins = Number(winner.id) === Number(candidate.id);
    matches.push({ id: Number(l.id), posted_on: day(l.posted_on), payee: l.payee, amount_cents: Number(l.amount_cents), status: l.status, wins, beaten_by: wins ? null : { id: Number(winner.id), name: names.get(Number(winner.id)) || '' } });
  }
  return { from, to: today, days: TEST_DAYS, lines_checked: lines.length, count: matches.length, wins: matches.filter((m) => m.wins).length, beaten: matches.filter((m) => !m.wins).length, matches: matches.slice(0, 100), truncated: matches.length > 100 };
}
