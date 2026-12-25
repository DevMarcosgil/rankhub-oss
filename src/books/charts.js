// src/books/charts.js — the chart of accounts of a book (one project): the two seed charts, setup, accounts, the
// account register and the book's settings. Spec "Data model" 171, "System accounts". Amounts are BigInt cents.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { seedRates } from './mileage-rates.js'; // Books PR 6a: the verified IRS mileage rates

const here = path.dirname(fileURLToPath(import.meta.url));
export const CHARTS = ['contractor', 'realtor'];
export const TYPES = ['asset', 'liability', 'equity', 'income', 'expense'];
// System accounts (spec): resolved by detail_type. Seeded with is_system=1; never deactivated; never added by hand.
export const SYSTEM = ['undeposited_funds', 'accounts_receivable', 'accounts_payable', 'uncategorized_costs', 'sales_tax_payable', 'opening_balance_equity', 'owners_equity', 'bad_debt', 'mileage', 'depreciation', 'accumulated_depreciation', 'inventory_asset'];
const REQUIRED = [...SYSTEM, 'checking', 'uncategorized_income', 'uncategorized_expense'];

const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const isoDate = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
// Debit-normal accounts (asset, expense) grow with debits; the rest with credits.
export const natural = (type, dr, cr) => (type === 'asset' || type === 'expense' ? big(dr) - big(cr) : big(cr) - big(dr));
export function dollars(c) {
  const n = big(c); const a = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}${(a / 100n).toLocaleString('en-US')}.${String(a % 100n).padStart(2, '0')}`;
}

const cache = new Map();
export function loadChart(name) {
  if (!CHARTS.includes(name)) fail(400, `Choose the ${CHARTS.join(' or ')} chart`);
  if (!cache.has(name)) cache.set(name, JSON.parse(fs.readFileSync(path.join(here, 'charts', `${name}.json`), 'utf8')));
  return cache.get(name);
}
export function validateChart(chart) {
  const out = [];
  const numbers = new Set();
  for (const a of chart.accounts) {
    if (!/^[0-9A-Za-z-]{1,8}$/.test(String(a.number))) out.push(`bad number ${a.number}`);
    if (numbers.has(a.number)) out.push(`duplicate number ${a.number}`);
    numbers.add(a.number);
    if (!TYPES.includes(a.type)) out.push(`${a.number}: bad type ${a.type}`);
    if (!a.name || a.name.length > 120) out.push(`${a.number}: bad name`);
  }
  for (const d of REQUIRED) {
    const n = chart.accounts.filter((a) => a.detail_type === d).length;
    if (n !== 1) out.push(`${d}: ${n} accounts (need exactly 1)`);
  }
  const by = (num) => chart.accounts.find((a) => a.number === num);
  if (by(chart.defaults?.income)?.type !== 'income') out.push('default income is not an income account');
  if (by(chart.defaults?.expense)?.type !== 'expense') out.push('default expense is not an expense account');
  if (!by(chart.defaults?.bank)?.is_bank) out.push('default bank is not a bank account');
  return out;
}

// Inside the caller's transaction. INSERT IGNORE on UNIQUE(project_id, number): a replay adds nothing.
export async function seedChart(db, scope, name) {
  const chart = loadChart(name);
  const problems = validateChart(chart);
  if (problems.length) fail(500, `Chart ${name} is invalid: ${problems[0]}`);
  for (const a of chart.accounts) {
    await db.run('INSERT IGNORE INTO books_accounts (workspace_id, project_id, number, name, type, detail_type, is_bank, is_system, description) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, a.number, a.name, a.type, a.detail_type || '', a.is_bank ? 1 : 0, SYSTEM.includes(a.detail_type) ? 1 : 0, a.description || '']);
  }
  const idFor = async (number) => (await db.get('SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND number=?', [scope.workspaceId, scope.projectId, number]))?.id ?? null;
  await db.run(`INSERT INTO books_settings (project_id, workspace_id, chart, default_income_account_id, default_expense_account_id, default_bank_account_id) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE default_income_account_id=COALESCE(default_income_account_id, VALUES(default_income_account_id)),
      default_expense_account_id=COALESCE(default_expense_account_id, VALUES(default_expense_account_id)), default_bank_account_id=COALESCE(default_bank_account_id, VALUES(default_bank_account_id))`,
    [scope.projectId, scope.workspaceId, name, await idFor(chart.defaults.income), await idFor(chart.defaults.expense), await idFor(chart.defaults.bank)]);
  await seedRates(db, scope); // Books PR 6a: the two 2026 IRS business rates with their irs.gov sources (INSERT IGNORE)
  await activity(db, scope, 'books.chart.seeded', null, `${name} chart, ${chart.accounts.length} accounts`);
  return { chart: name, accounts: chart.accounts.length };
}
export async function setupBook(scope, input) {
  const name = CHARTS.includes(input.chart) ? input.chart : fail(400, `Choose the ${CHARTS.join(' or ')} chart`);
  return tx(async (db) => {
    const cur = await db.get('SELECT chart FROM books_settings WHERE project_id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    if (cur && cur.chart !== name) fail(409, `This book already uses the ${cur.chart} chart. Add accounts on Books › Accounts instead.`);
    return seedChart(db, scope, name);
  });
}
export async function settingsRow(scope) {
  return one('SELECT * FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
}
export const VIEW_BASES = ['cash', 'accrual'];
// A/R and A/P lines are posted basis 'accrual' only (src/books/hooks.js). A cash reading of those accounts is empty
// even when the journal posted, so their balance and register always use the accrual ledger.
export const ACCRUAL_ACCOUNTS = ['accounts_receivable', 'accounts_payable'];
export const accrualAccount = (detail) => ACCRUAL_ACCOUNTS.includes(detail);
// cash or accrual when the caller named one; null when the page should use the book's setting.
export function namedBasis(v) {
  return v === 'cash' || v === 'accrual' ? v : null;
}
// The book's report basis. Missing row or an unrecognised value is cash: that is this owner's default.
export async function accountingBasis(scope) {
  const row = await one('SELECT accounting_basis FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return row?.accounting_basis === 'accrual' ? 'accrual' : 'cash';
}
export async function saveSettings(scope, input) {
  return tx(async (db) => {
    const cur = await db.get('SELECT * FROM books_settings WHERE project_id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    if (!cur) fail(409, 'Set up the chart first');
    const pick = async (v, label, ok) => {
      const a = await db.get('SELECT id, type, is_bank, active FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(v, label), scope.workspaceId, scope.projectId]);
      if (!a || !Number(a.active) || !ok(a)) fail(400, `${label}: pick an active account of the right kind`);
      return Number(a.id);
    };
    const income = await pick(input.default_income_account_id ?? cur.default_income_account_id, 'Default income account', (a) => a.type === 'income');
    const expense = await pick(input.default_expense_account_id ?? cur.default_expense_account_id, 'Default expense account', (a) => a.type === 'expense');
    const bank = await pick(input.default_bank_account_id ?? cur.default_bank_account_id, 'Default bank account', (a) => Number(a.is_bank) === 1);
    const fy = Number(input.fiscal_year_start ?? cur.fiscal_year_start);
    if (!Number.isInteger(fy) || fy < 1 || fy > 12) fail(400, 'Fiscal year starts in a month 1 to 12');
    // Omitted keeps the stored basis. A sent value must be cash or accrual; it never rewrites posted lines.
    const basis = input.accounting_basis === undefined
      ? (cur.accounting_basis === 'accrual' ? 'accrual' : 'cash')
      : (namedBasis(input.accounting_basis) || fail(400, 'Accounting basis is Cash or Accrual'));
    await db.run('UPDATE books_settings SET default_income_account_id=?, default_expense_account_id=?, default_bank_account_id=?, fiscal_year_start=?, accounting_basis=? WHERE project_id=?', [income, expense, bank, fy, basis, scope.projectId]);
    await activity(db, scope, 'books.settings', null, `defaults income #${income}, expense #${expense}, bank #${bank}; fiscal year starts month ${fy}; accounting basis ${basis}`);
    return { saved: true };
  });
}

export async function listAccounts(scope, { basis } = {}) {
  const b = namedBasis(basis) || await accountingBasis(scope);
  const rows = await q(`SELECT a.id, a.number, a.name, a.type, a.detail_type, a.is_bank, a.is_system, a.active,
      COALESCE(SUM(l.debit_cents), 0) AS dr, COALESCE(SUM(l.credit_cents), 0) AS cr
    FROM books_accounts a LEFT JOIN books_journal_lines l ON l.account_id=a.id AND l.workspace_id=a.workspace_id
      AND (
        (a.detail_type IN ('accounts_receivable', 'accounts_payable') AND l.basis IN ('accrual', 'both'))
        OR (a.detail_type NOT IN ('accounts_receivable', 'accounts_payable') AND l.basis IN (?, 'both'))
      )
    WHERE a.workspace_id=? AND a.project_id=?
    GROUP BY a.id, a.number, a.name, a.type, a.detail_type, a.is_bank, a.is_system, a.active ORDER BY a.number`, [b, scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), number: r.number, name: r.name, type: r.type, detail_type: r.detail_type, is_bank: !!Number(r.is_bank), is_system: !!Number(r.is_system), active: !!Number(r.active), balance_cents: natural(r.type, r.dr, r.cr), balance_basis: accrualAccount(r.detail_type) ? 'accrual' : b }));
}
export async function addAccount(scope, input) {
  const number = str(input.number, { max: 8, min: 1, label: 'Number' });
  if (!/^[0-9A-Za-z-]{1,8}$/.test(number)) fail(400, 'Number: up to 8 letters, digits or dashes');
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const type = TYPES.includes(input.type) ? input.type : fail(400, `Type is ${TYPES.join(', ')}`);
  const detail = String(input.detail_type || '').trim().toLowerCase();
  if (detail && !/^[a-z0-9_]{1,32}$/.test(detail)) fail(400, 'Detail type: lowercase letters, digits and _');
  if (REQUIRED.includes(detail)) fail(400, `"${detail}" is a system detail type; it comes from the chart`);
  return tx(async (db) => {
    if (!(await db.get('SELECT 1 AS x FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]))) fail(409, 'Set up the chart first');
    if (await db.get('SELECT id FROM books_accounts WHERE project_id=? AND number=?', [scope.projectId, number])) fail(409, `Account ${number} exists`);
    const r = await db.run('INSERT INTO books_accounts (workspace_id, project_id, number, name, type, detail_type, is_bank, description) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, number, name, type, detail, input.is_bank === '1' || input.is_bank === true ? 1 : 0, str(input.description, { max: 255, label: 'Description' })]);
    await activity(db, scope, 'books.account.added', r.insertId, `${number} ${name} (${type})`);
    return { id: Number(r.insertId) };
  });
}
// Closeout 3c #103: rename / retype an account. The create guards carry over (a duplicate name+type is a 409);
// an archived (inactive) account is read-only until it is set active again, and a system account keeps its type.
export async function updateAccount(scope, input) {
  const name = input.name === undefined ? undefined : str(input.name, { max: 120, min: 1, label: 'Name' });
  const type = input.type === undefined ? undefined : (TYPES.includes(input.type) ? input.type : fail(400, `Type is ${TYPES.join(', ')}`));
  if (name === undefined && type === undefined) fail(400, 'Send a new name or a new type');
  return tx(async (db) => {
    const a = await db.get('SELECT * FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.account_id, 'Account'), scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Account not found');
    if (!Number(a.active)) fail(409, `${a.name} is archived; set it active before editing it`);
    const nextName = name ?? a.name;
    const nextType = type ?? a.type;
    if (nextType !== a.type && Number(a.is_system)) fail(409, `${a.name} is a system account; its type stays ${a.type}`);
    if (await db.get('SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND id<>? AND name=? AND type=?', [scope.workspaceId, scope.projectId, a.id, nextName, nextType])) fail(409, `A ${nextType} account named "${nextName}" already exists`);
    await db.run('UPDATE books_accounts SET name=?, type=? WHERE id=? AND workspace_id=? AND project_id=?', [nextName, nextType, a.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'books.account.updated', a.id, `${a.number} ${a.name} (${a.type}) -> ${nextName} (${nextType})`);
    return { id: Number(a.id), name: nextName, type: nextType };
  });
}
export async function setActive(scope, input) {
  const active = ['1', 'true', 'on', 1, true].includes(input.active) ? 1 : 0;
  return tx(async (db) => {
    const a = await db.get('SELECT * FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.account_id, 'Account'), scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Account not found');
    if (!active && Number(a.is_system)) fail(409, `${a.name} is a system account; it stays active`);
    const cfg = await db.get('SELECT * FROM books_settings WHERE project_id=?', [scope.projectId]);
    if (!active && [cfg?.default_income_account_id, cfg?.default_expense_account_id, cfg?.default_bank_account_id].map(Number).includes(Number(a.id))) fail(409, `${a.name} is a default account on Books › Settings; pick another default first`);
    await db.run('UPDATE books_accounts SET active=? WHERE id=?', [active, a.id]);
    await activity(db, scope, active ? 'books.account.activated' : 'books.account.deactivated', a.id, `${a.number} ${a.name}`);
    return { id: Number(a.id), active: !!active };
  });
}
export async function accountRegister(scope, { id, basis, from = null, to = null, page = 1 } = {}) {
  const limit = 5000;
  const offset = (Number(page) - 1) * limit;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % limit) fail(400, 'Invalid register page');
  const a = await one('SELECT * FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Account'), scope.workspaceId, scope.projectId]);
  if (!a) fail(404, 'Account not found');
  const accrualLocked = accrualAccount(a.detail_type);
  const b = accrualLocked ? 'accrual' : (namedBasis(basis) || await accountingBasis(scope));
  const base = [scope.workspaceId, scope.projectId, a.id, b];
  let opening = 0n;
  if (from) {
    const o = await one(`SELECT COALESCE(SUM(l.debit_cents),0) AS dr, COALESCE(SUM(l.credit_cents),0) AS cr FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
      WHERE l.workspace_id=? AND l.project_id=? AND l.account_id=? AND l.basis IN (?,'both') AND j.entry_date < ?`, [...base, from]);
    opening = natural(a.type, o.dr, o.cr);
  }
  let where = ''; const extra = [];
  if (from) { where += ' AND j.entry_date >= ?'; extra.push(from); }
  if (to) { where += ' AND j.entry_date <= ?'; extra.push(to); }
  // Compute both balances over the entire selected period before paging. A journal can
  // have multiple lines in the same account, so use the line ID to break ties.
  const rows = await q(`SELECT j.id AS journal_id, j.entry_date, j.memo, j.source_kind, j.source_id, j.reversal_of_id, l.debit_cents, l.credit_cents, l.memo AS line_memo,
      COUNT(*) OVER () AS line_count, SUM(l.debit_cents-l.credit_cents) OVER () AS period_net,
      SUM(l.debit_cents-l.credit_cents) OVER (ORDER BY j.entry_date, j.id, l.id ROWS UNBOUNDED PRECEDING) AS running_net
    FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.account_id=? AND l.basis IN (?,'both')${where} ORDER BY j.entry_date, j.id, l.id LIMIT ? OFFSET ?`, [...base, ...extra, limit, offset]);
  if (offset && !rows.length) fail(404, 'Register page not found');
  const balance = net => opening + natural(a.type, net, 0);
  const out = rows.map(({ running_net, period_net, line_count, ...r }) => ({
    ...r, entry_date: isoDate(r.entry_date), balance_cents: balance(running_net),
  }));
  return { account: a, basis: b, accrual_locked: accrualLocked, opening_cents: opening, rows: out,
    closing_cents: balance(rows[0]?.period_net), total: Number(rows[0]?.line_count || 0), offset, limit };
}
