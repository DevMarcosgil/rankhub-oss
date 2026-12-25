// test/books-p4-fixture.js — shared by test/books-p4-*.test.js (not a test file: the runner's glob is test/*.test.js).
// One book = one project on the contractor chart, the ledger live from 2026-01-01 (live: false leaves it not started),
// plus helpers: a bank account on a ledger account number, a CSV statement, an import, counts, a manual entry.
import assert from 'node:assert/strict';
import { q, one } from '../src/db.js';
import { createWorkspaceWithOwner, signSession, hashPassword } from '../src/auth.js';
import { tx } from '../src/crm/store.js';
import { setWorkspaceApps } from '../src/entitlements.js';
import * as charts from '../src/books/charts.js';
import * as ledger from '../src/books/ledger.js';
import { createBrowser } from './helpers.js';

export const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

export async function makeBook(email, { live = true, app = null } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books', 'field', 'crm'], { source: 'owner' });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId);
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  if (live) await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const acct = async (number) => Number((await one('SELECT id FROM books_accounts WHERE project_id=? AND number=?', [projectId, number])).id);
  const cookie = `rh_session=${session(userId, workspaceId)}`;
  const b = app ? createBrowser(app, { cookie }) : null;
  const url = (tool, extra = '') => `/books/${tool}?format=json&project=${projectId}${extra}`;
  return {
    s, workspaceId, userId, projectId, acct, cookie, b, url,
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
  };
}
// A second login in the same workspace holding exactly these Team permissions (role 'member').
export async function memberWith(app, t, perms, email) {
  const uid = Number((await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member'])).insertId);
  const role = Number((await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, `Role ${email}`, JSON.stringify(perms)])).insertId);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  return { userId: uid, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: uid }, b: createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` }) };
}
export async function bankFor(t, number = '1000', extra = {}) {
  const accounts = await import('../src/books/bank-accounts.js');
  return (await accounts.createBankAccount(t.s, { account_id: await t.acct(number), ...extra })).id;
}
export const csv = (rows, header = 'Date,Description,Amount,Reference') => `${header}\n${rows.map((r) => r.join(',')).join('\n')}\n`;
export async function importCsv(t, bankId, text, extra = {}) {
  const imp = await import('../src/books/bank-import.js');
  return imp.commitImport(t.s, { bank_account_id: bankId, text, filename: 'test.csv', ...extra }, { today: '2026-06-30' });
}
export const lines = (projectId, where = '1=1', params = []) => q(`SELECT * FROM books_bank_lines WHERE project_id=? AND ${where} ORDER BY id`, [projectId, ...params]);
export const count = async (sql, params = []) => Number((await one(sql, params)).n);
export const journalCount = (projectId) => count('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [projectId]);
export const lineId = async (t, fitid) => Number((await one('SELECT id FROM books_bank_lines WHERE project_id=? AND fitid=?', [t.projectId, fitid])).id);
// A manual entry: Dr / Cr by account number, basis both. Returns the journal id.
export async function manual(t, date, memo, dr, cr, cents) {
  const r = await tx(async (db) => ledger.post(db, t.s, { kind: 'manual', date, memo, lines: [{ account_id: await t.acct(dr), debit: BigInt(cents), basis: 'both' }, { account_id: await t.acct(cr), credit: BigInt(cents), basis: 'both' }] }));
  return r.id;
}
// debit - credit of one account on a basis (cash+both by default; accrual+both for A/R and A/P).
export const net = async (projectId, number, basis = 'cash') => Number((await one(`SELECT COALESCE(SUM(l.debit_cents),0) - COALESCE(SUM(l.credit_cents),0) AS n FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.project_id=? AND a.number=? AND l.basis IN (?,'both')`, [projectId, number, basis])).n);
// Debits equal credits on both bases: every entry this lane posts is balanced.
export async function balanced(projectId) {
  for (const basis of ['accrual', 'cash']) {
    const r = await one("SELECT COALESCE(SUM(debit_cents),0) AS dr, COALESCE(SUM(credit_cents),0) AS cr FROM books_journal_lines WHERE project_id=? AND basis IN (?,'both')", [projectId, basis]);
    assert.equal(Number(r.dr), Number(r.cr), `${basis} basis balances`);
  }
}
