// test/books-accounts.test.js — Books P2: migration 171, the two seed charts, setup, accounts and the register.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const charts = await import('../src/books/charts.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/books/${tool}?format=json&project=${projectId}${extra}`;
  return { workspaceId, userId, projectId, b, scope: { workspaceId, projectId, userId },
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (tool, payload) => b.post(url(tool), payload) };
}
async function member(t, role, email) {
  const id = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
  return { act: (tool, payload) => b.post(`/books/${tool}?format=json&project=${t.projectId}`, payload) };
}

const REALTY_COA = ['Commission Income - Listing', 'Commission Income - Buyer', 'Referral Income', 'Lease / Rental Income', 'Brokerage Split', 'Referral Fees Paid', 'Photography / Video', 'Staging', 'Signs / Lockboxes', 'Closing Gifts', 'Transaction Fees', 'MLS & Board Dues', 'License & CE', 'E&O Insurance', 'Marketing - Ads', 'Marketing - Print', 'Software / CRM', 'Vehicle / Mileage', 'Phone / Internet', 'Office', 'Meals / Client Entertainment', 'Professional Fees'];

test('both charts validate: every system account once, defaults resolve, numbers unique; realtor carries the Realty Books COA', () => {
  for (const name of charts.CHARTS) assert.deepEqual(charts.validateChart(charts.loadChart(name)), [], name);
  const c = charts.loadChart('contractor');
  assert.ok(c.accounts.length >= 40, `contractor default has ${c.accounts.length} accounts`);
  assert.match(c.source, /default/i, 'the contractor chart says it is a default');
  const names = charts.loadChart('realtor').accounts.map((a) => a.name);
  for (const n of REALTY_COA) assert.ok(names.includes(n), n);
});

test('migration 171: five tables, the journal source key, no charset clause', async () => {
  for (const t of ['books_accounts', 'books_settings', 'books_journal', 'books_journal_lines', 'books_close_overrides']) {
    assert.ok(await one('SELECT 1 AS x FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?', [t]), t);
  }
  const key = await q("SELECT column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='books_journal' AND index_name='uq_books_journal_source' ORDER BY seq_in_index");
  assert.deepEqual(key.map((r) => r.c || r.COLUMN_NAME), ['project_id', 'source_kind', 'source_id', 'source_seq', 'reversal_of_id']);
  const nullable = await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='books_journal' AND column_name IN ('source_id','source_seq','reversal_of_id') AND is_nullable='YES'");
  assert.equal(nullable.length, 0, 'no nullable column in the UNIQUE key');
  assert.doesNotMatch(fs.readFileSync('migrations/171_books_ledger.sql', 'utf8'), /CHARACTER SET|COLLATE/i);
});

test('setup seeds the chart once (replay adds nothing), sets defaults, and is books.close only', async () => {
  const t = await tenant('setup@example.com');
  const m = await member(t, 'member', 'm@example.com');
  assert.equal((await m.act('settings', { action: 'setup', chart: 'contractor' })).statusCode, 403, 'member has no books.close');
  let r = await t.act('settings', { action: 'setup', chart: 'contractor' });
  assert.equal(r.statusCode, 200, r.body);
  const n = Number((await one('SELECT COUNT(*) AS n FROM books_accounts WHERE project_id=?', [t.projectId])).n);
  assert.equal(n, charts.loadChart('contractor').accounts.length);
  r = await t.act('settings', { action: 'setup', chart: 'contractor' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_accounts WHERE project_id=?', [t.projectId])).n), n, 'replay adds nothing');
  const s = await one('SELECT * FROM books_settings WHERE project_id=?', [t.projectId]);
  const num = async (id) => (await one('SELECT number FROM books_accounts WHERE id=?', [id])).number;
  assert.equal(await num(s.default_income_account_id), '4000');
  assert.equal(await num(s.default_expense_account_id), '6999');
  assert.equal(await num(s.default_bank_account_id), '1000');
  assert.equal(s.backfill_from, null, 'seeding does not switch the ledger on');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM books_accounts WHERE project_id=? AND is_system=1", [t.projectId])).n), charts.SYSTEM.length);
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.chart.seeded' AND project_id=?", [t.projectId]));
  assert.equal((await t.act('settings', { action: 'setup', chart: 'realtor' })).statusCode, 409, 'a seeded book cannot switch charts');
});

test('accounts: add, duplicate number 409, system account cannot be deactivated, register and isolation', async () => {
  const t = await tenant('accts@example.com');
  await t.act('settings', { action: 'setup', chart: 'contractor' });
  let r = await t.act('accounts', { action: 'add-account', number: '6420', name: 'Drone Service', type: 'expense' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await t.act('accounts', { action: 'add-account', number: '6420', name: 'Again', type: 'expense' })).statusCode, 409);
  assert.equal((await t.act('accounts', { action: 'add-account', number: '6421', name: 'Fake AR', type: 'asset', detail_type: 'accounts_receivable' })).statusCode, 400, 'system detail types come only from the chart');
  const ar = await one("SELECT id FROM books_accounts WHERE project_id=? AND detail_type='accounts_receivable'", [t.projectId]);
  assert.equal((await t.act('accounts', { action: 'set-active', account_id: ar.id, active: '0' })).statusCode, 409);
  const vm = await t.read('accounts');
  assert.ok(vm.tables[0].rows.some((x) => x.number === '6420'));
  const reg = await t.read('account', `&id=${ar.id}`);
  assert.equal(reg.state, 'ok');
  const other = await tenant('other@example.com');
  const res = await other.b.get(`/books/account?format=json&project=${other.projectId}&id=${ar.id}`);
  assert.notEqual(res.statusCode, 200, 'another workspace cannot open this account');
});

test('settings JSON carries no account balances, and a books.view role without money.view sees none', async () => {
  const t = await tenant('nomoney@example.com');
  await t.act('settings', { action: 'setup', chart: 'contractor' });
  const owner = await t.read('settings');
  assert.ok(owner.extra.accounts.length > 0);
  assert.ok(owner.extra.accounts.every((a) => a.balance_cents === undefined), 'settings lists accounts without balances');
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'bv@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q("INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?, 'Books reader', ?)", [t.workspaceId, JSON.stringify(['books.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  const b = createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
  const res = await b.get(`/books/settings?format=json&project=${t.projectId}`);
  assert.equal(res.statusCode, 200, res.body);
  const vm = res.json();
  assert.equal(vm.extra.perms.money_view, false);
  assert.equal(vm.extra.money_hidden, true);
  assert.ok(vm.extra.accounts.every((a) => a.balance_cents == null), 'no balance reaches a role without money.view');
  assert.doesNotMatch(res.body, /balance_cents"\s*:\s*-?\d/);
});
