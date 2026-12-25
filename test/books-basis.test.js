// Books accounting basis (migration 213): cash is the default; Settings can switch to accrual; reports follow it
// when ?basis= is absent; posted lines are not rewritten.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { tx } = await import('../src/crm/store.js');
const charts = await import('../src/books/charts.js');
const reports = await import('../src/books/reports.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function book(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { s, projectId, b };
}

test('a new book is cash, Settings can switch it, and a report without ?basis= follows it', async () => {
  const t = await book('basis@example.com');
  const row = await one('SELECT accounting_basis FROM books_settings WHERE project_id=?', [t.projectId]);
  assert.equal(row.accounting_basis, 'cash');
  assert.equal(await charts.accountingBasis(t.s), 'cash');
  const home = await t.b.get(`/books/home?format=json&project=${t.projectId}`);
  assert.equal(home.statusCode, 200, home.body);
  assert.equal(home.json().extra.basis, 'cash');
  assert.ok(home.json().kpis.some((k) => k.label === 'Net income (month)' && k.sub === 'cash'));
  const page = await t.b.get(`/books/settings?project=${t.projectId}`);
  assert.match(page.body, /name="accounting_basis"/);
  assert.match(page.body, /value="cash"[^>]*selected|selected[^>]*value="cash"/);
  const linesBefore = Number((await one('SELECT COUNT(*) AS n FROM books_journal_lines WHERE project_id=?', [t.projectId])).n);
  const saved = await t.b.post(`/books/settings?format=json&project=${t.projectId}`, { action: 'save-settings', accounting_basis: 'accrual', fiscal_year_start: '1' });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(await charts.accountingBasis(t.s), 'accrual');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal_lines WHERE project_id=?', [t.projectId])).n), linesBefore, 'switching basis does not post or delete lines');
  const tb = await t.b.get(`/books/trial-balance?format=json&project=${t.projectId}`);
  assert.equal(tb.json().extra.filters.basis, 'accrual', 'no ?basis= uses the setting');
  const named = await t.b.get(`/books/trial-balance?format=json&project=${t.projectId}&basis=cash`);
  assert.equal(named.json().extra.filters.basis, 'cash', 'an explicit basis still wins');
  const bad = await t.b.post(`/books/settings?format=json&project=${t.projectId}`, { action: 'save-settings', accounting_basis: 'tax', fiscal_year_start: '1' });
  assert.equal(bad.statusCode, 400);
  assert.equal(await charts.accountingBasis(t.s), 'accrual');
  const tiles = await reports.homeTiles(t.s);
  assert.equal(tiles.basis, 'accrual');
});
