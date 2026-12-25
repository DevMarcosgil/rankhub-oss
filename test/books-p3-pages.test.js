// test/books-p3-pages.test.js — Books PR 3 report pages (JSON, CSV, print), the Reports index, the spec's
// /books/reports/:key paths, the money gate, the locked app (Task 5) and the management pack PDF (Task 6).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedBook, session } from './books-fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');
const pack = await import('../src/books/pack.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

// A member whose only Team role grants books.view: Books pages open, amounts do not (no money.view).
async function reader(t, email = 'reader@example.com') {
  const uid = Number((await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member'])).insertId);
  const role = Number((await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Books reader', JSON.stringify(['books.view'])])).insertId);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  return createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
}
const yr = '&from=2026-01-01&to=2026-12-31';
const yrA = `${yr}&basis=accrual`;

test('report pages read the ledger: P&L, compare, Balance Sheet, Cash Flow, agings, by party, by dimension, index', async () => {
  const t = await seedBook(app, 'pages@example.com');
  const row = (vm, label, i = 0) => vm.tables[i].rows.find((r) => r.line === label);
  assert.equal(row(await t.read('profit-loss', yrA), 'Net Income').amount, '1,750.00');
  assert.equal(row(await t.read('profit-loss', `${yr}&basis=cash`), 'Net Income').amount, '693.40');
  assert.equal(row(await t.read('profit-loss-compare', '&from=2026-03-01&to=2026-03-31&basis=accrual'), 'Net Income').pct, '-33.3%');
  const bs = await t.read('balance-sheet', '&as_of=2026-12-31&basis=accrual');
  assert.equal(bs.extra.balanced, true);
  assert.equal(row(bs, 'Total Assets').amount, '2,370.00');
  assert.equal(row(await t.read('cash-flow', yrA), 'Net change in cash').amount, '-450.00');
  const ar = await t.read('ar-aging', '&as_of=2026-03-20');
  assert.equal(ar.tables[0].rows.find((r) => r.party === 'Bob Roe')['b_31-60'], '1,120.00');
  assert.equal((await t.read('ap-aging', '&as_of=2026-02-20')).tables[0].rows.find((r) => r.party === 'ABC Supply').total, '450.00');
  for (const slug of ['profit-loss-by-job', 'profit-loss-by-location', 'sales-by-customer', 'expenses-by-vendor', 'expenses-by-account']) assert.ok((await t.read(slug, yr)).tables[0].rows.length > 0, slug);
  const cls = await t.read('profit-loss-by-class', yrA);
  assert.ok(cls.tables[0].columns.some((c) => c.label === 'Book $'), 'one column per book the viewer may see');
  assert.equal(row(cls, 'Net Income').total, '1,750.00');
  const idx = await t.read('reports');
  assert.ok(idx.tables[0].rows.length >= 16);
  assert.match(idx.extra.links[0].href, new RegExp(`^/books/reports/pack/${t.projectId}\\.pdf\\?`));
});

test('CSV, print and the spec paths', async () => {
  const t = await seedBook(app, 'csvprint@example.com');
  const csv = await t.b.get(`/books/profit-loss?format=csv&table=0&project=${t.projectId}${yrA}`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.body, /Net Income/);
  assert.match(csv.body, /1,750\.00/);
  const print = await t.b.get(`/books/balance-sheet?format=print&project=${t.projectId}&as_of=2026-12-31`);
  assert.equal(print.statusCode, 200);
  assert.match(print.body, /Total Liabilities and Equity/);
  for (const [key, slug] of [['pl', 'profit-loss'], ['pl-compare', 'profit-loss-compare'], ['pl-by-class', 'profit-loss-by-class'], ['pl-by-location', 'profit-loss-by-location'], ['pl-by-job', 'profit-loss-by-job'], ['balance-sheet', 'balance-sheet'], ['cash-flow', 'cash-flow'], ['ar-aging', 'ar-aging'], ['ap-aging', 'ap-aging'], ['sales-by-customer', 'sales-by-customer'], ['expenses-by-vendor', 'expenses-by-vendor'], ['expenses-by-account', 'expenses-by-account']]) {
    const r = await t.b.get(`/books/reports/${key}?project=${t.projectId}`);
    assert.equal(r.statusCode, 302, key);
    assert.equal(r.headers.location, `/books/${slug}?project=${t.projectId}`, key);
  }
  const bva = await t.b.get(`/books/reports/budget-vs-actual?project=${t.projectId}`); // Books PR 7a: budgets exist now
  assert.equal(bva.statusCode, 302);
  assert.equal(bva.headers.location, `/books/budget-vs-actual?project=${t.projectId}`);
});

test('without money.view: report pages show, amounts and percentages do not; a workspace without Books gets 403', async () => {
  const t = await seedBook(app, 'readerrpt@example.com');
  const b = await reader(t);
  for (const slug of ['profit-loss', 'profit-loss-compare', 'balance-sheet', 'cash-flow', 'ar-aging', 'expenses-by-account', 'profit-loss-by-job']) {
    const r = await b.get(t.url(slug, yr));
    assert.equal(r.statusCode, 200, slug);
    const vm = r.json();
    assert.equal(vm.extra.money_hidden, true, slug);
    for (const tb of vm.tables) assert.ok(tb.columns.every((c) => !/[$%]/.test(c.label)), `${slug}: no $ or % column`);
    assert.doesNotMatch(JSON.stringify(vm.tables), /\d+\.\d{2}/, `${slug}: no amount anywhere in the tables`);
    assert.ok((vm.kpis || []).every((k) => !/^\$/.test(String(k.value))), `${slug}: no money KPI`);
  }
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'locked@example.com', password: 'longenough123', workspaceName: 'Locked', plan: 'pro' });
  const pid = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'L', 'locked.example'])).insertId);
  const lb = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  assert.equal((await lb.get(`/books/profit-loss?format=json&project=${pid}`)).statusCode, 403);
});

test('management pack PDF: six pages, deterministic, money.view and the book guarded', async () => {
  const t = await seedBook(app, 'pack@example.com');
  const r = await t.b.get(`/books/reports/pack/${t.projectId}.pdf?from=2026-01-01&to=2026-12-31`);
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.headers['content-type'], /application\/pdf/);
  assert.match(r.headers['content-disposition'], /Management-pack-\d+-2026-01-01-to-2026-12-31\.pdf/);
  assert.equal(r.rawPayload.subarray(0, 5).toString(), '%PDF-');
  const doc = await PDFDocument.load(r.rawPayload);
  assert.ok(doc.getPageCount() >= 6, 'cover, P&L, Balance Sheet, Cash Flow, A/R aging, A/P aging');
  assert.equal(doc.getTitle(), 'Management pack - Book - 2026-01-01 to 2026-12-31');
  const one = await pack.packPdf(t.s, { from: '2026-01-01', to: '2026-12-31', bookName: 'Book' });
  const two = await pack.packPdf(t.s, { from: '2026-01-01', to: '2026-12-31', bookName: 'Book' });
  assert.ok(Buffer.from(one).equals(Buffer.from(two)), 'same book and period, same bytes');
  assert.equal((await (await reader(t)).get(`/books/reports/pack/${t.projectId}.pdf`)).statusCode, 403, 'books.view without money.view');
  const other = await seedBook(app, 'packother@example.com');
  assert.equal((await t.b.get(`/books/reports/pack/${other.projectId}.pdf`)).statusCode, 404, 'another workspace');
  assert.equal((await t.b.get('/books/reports/pack/abc.pdf')).statusCode, 404, 'not an id');
  assert.equal((await t.b.get(`/books/reports/pack/${t.projectId}.pdf?from=2026-12-31&to=2026-01-01`)).statusCode, 400);
});

// ---- gates, defaults and wire-level hardening (Books PR 3, 2026-10-10) ----
const ALL_PAGES = ['reports', 'profit-loss', 'profit-loss-compare', 'profit-loss-by-class', 'profit-loss-by-location', 'profit-loss-by-job', 'balance-sheet', 'cash-flow', 'ar-aging', 'ap-aging', 'sales-by-customer', 'expenses-by-vendor', 'expenses-by-account'];
async function memberWith(t, perms, email) {
  const uid = Number((await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member'])).insertId);
  const role = Number((await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, `Role ${email}`, JSON.stringify(perms)])).insertId);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  return createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
}

test('without books.view: every report page and the pack give nothing (403, no amounts); with both permissions they work', async () => {
  const t = await seedBook(app, 'gates@example.com');
  const none = await memberWith(t, ['jobs.view', 'money.view'], 'nobooks-perm@example.com'); // money.view alone is not enough
  for (const slug of ALL_PAGES) {
    const r = await none.get(t.url(slug, yrA));
    assert.equal(r.statusCode, 403, slug);
    assert.doesNotMatch(r.body, /\d+\.\d{2}/, `${slug}: no amount in a refusal`);
  }
  assert.equal((await none.get(`/books/reports/pack/${t.projectId}.pdf`)).statusCode, 403);
  const full = await memberWith(t, ['books.view', 'money.view'], 'full-perm@example.com');
  for (const slug of ALL_PAGES) assert.equal((await full.get(t.url(slug, yrA))).statusCode, 200, slug);
  assert.equal((await full.get(`/books/reports/pack/${t.projectId}.pdf?from=2026-01-01&to=2026-12-31`)).statusCode, 200);
  // another workspace's project id never opens: the pack is 404 and no data of that book leaks into the pages
  const other = await seedBook(app, 'gates-other@example.com');
  assert.equal((await t.b.get(`/books/reports/pack/${other.projectId}.pdf`)).statusCode, 404);
  const foreign = await t.b.get(`/books/ar-aging?format=json&project=${other.projectId}&as_of=2026-03-20`);
  assert.doesNotMatch(foreign.body, /Bob Roe|1,120\.00/, 'a foreign ?project= does not open the other workspace book');
  // not signed in
  const anon = createBrowser(app, {});
  const a1 = await anon.get(`/books/profit-loss?format=json&project=${t.projectId}${yrA}`);
  assert.ok([302, 401, 403].includes(a1.statusCode), `anonymous: ${a1.statusCode}`);
  assert.doesNotMatch(a1.body, /1,750\.00/);
  const a2 = await anon.get(`/books/reports/pack/${t.projectId}.pdf`);
  assert.ok([302, 401, 403].includes(a2.statusCode), `anonymous pack: ${a2.statusCode}`);
});

test('the Books app off: pages and the pack answer 403 even for the owner', async () => {
  const t = await seedBook(app, 'appoff@example.com');
  const { setWorkspaceApps } = await import('../src/entitlements.js');
  await setWorkspaceApps(t.workspaceId, ['books'], { status: 'canceled', source: 'owner' });
  assert.equal((await t.b.get(t.url('profit-loss', yrA))).statusCode, 403);
  assert.equal((await t.b.get(`/books/reports/pack/${t.projectId}.pdf`)).statusCode, 403);
});

test('the report basis follows Books Settings; ?basis= wins; the cash Balance Sheet says why A/R is empty; the pack follows the same rule', async () => {
  const t = await seedBook(app, 'defbasis@example.com');
  const net = async (extra) => (await t.read('profit-loss', `${yr}${extra}`)).tables[0].rows.find((r) => r.line === 'Net Income').amount;
  assert.equal(await net(''), '693.40', 'a book never switched reads cash (migration 213 default)');
  assert.equal(await net('&basis=accrual'), '1,750.00');
  await q("UPDATE books_settings SET accounting_basis='accrual' WHERE project_id=?", [t.projectId]);
  assert.equal(await net(''), '1,750.00', 'the setting moved the default');
  assert.equal(await net('&basis=cash'), '693.40', 'the named basis wins');
  assert.equal(await net('&basis=garbage'), '1,750.00', 'an unknown basis falls back to the setting');
  const bsCash = await t.read('balance-sheet', '&as_of=2026-12-31&basis=cash');
  assert.match(bsCash.tables[0].note, /Accounts Receivable and Accounts Payable/);
  assert.equal(bsCash.extra.balanced, true);
  const pdfA = await t.b.get(`/books/reports/pack/${t.projectId}.pdf?from=2026-01-01&to=2026-12-31`);
  const pdfC = await t.b.get(`/books/reports/pack/${t.projectId}.pdf?from=2026-01-01&to=2026-12-31&basis=cash`);
  assert.equal(pdfA.statusCode, 200); assert.equal(pdfC.statusCode, 200);
  assert.ok(!Buffer.from(pdfA.rawPayload).equals(Buffer.from(pdfC.rawPayload)), 'cash and accrual packs differ');
});

test('page figures are the library figures: P&L net income and the Balance Sheet current-year income agree', async () => {
  const t = await seedBook(app, 'pagetie@example.com');
  const { profitAndLoss, balanceSheet } = await import('../src/books/financials.js');
  for (const basis of ['accrual', 'cash']) {
    const pl = await t.read('profit-loss', `${yr}&basis=${basis}`);
    const lib = await profitAndLoss(t.s, { from: '2026-01-01', to: '2026-12-31', basis });
    assert.equal(BigInt(pl.extra.net_income_cents), lib.net_income, basis);
    const bs = await t.read('balance-sheet', `&as_of=2026-12-31&basis=${basis}`);
    const libBs = await balanceSheet(t.s, { asOf: '2026-12-31', basis });
    assert.equal(bs.tables[0].rows.find((r) => r.line === 'Net Income (this fiscal year)').amount.replace(/[,.]/g, ''), String(libBs.net_income), basis);
    assert.equal(libBs.net_income, lib.net_income, `${basis}: the Balance Sheet's current-year income is the P&L's, same year`);
  }
});

test('a wild range is refused or cheap, never a 500: bad dates, reversed ranges, huge ranges', async () => {
  const t = await seedBook(app, 'wild@example.com');
  for (const extra of ['&from=garbage&to=2026-01-01', '&from=2026-12-31&to=2026-01-01', '&from=0001-01-01&to=9999-12-31', '&as_of=2026-02-30', '&compare=nonsense&from=2026-01-01&to=2026-01-31']) {
    for (const slug of ['profit-loss', 'profit-loss-compare', 'balance-sheet', 'cash-flow', 'ar-aging', 'profit-loss-by-job']) {
      const r = await t.b.get(t.url(slug, extra));
      assert.ok(r.statusCode < 500, `${slug} ${extra}: ${r.statusCode} ${r.body.slice(0, 120)}`);
    }
  }
});

test('reading reports posts nothing: journal, lines, activity and settings are unchanged after every page and the pack', async () => {
  const t = await seedBook(app, 'readonly@example.com');
  const snap = async () => JSON.stringify([
    await q('SELECT COUNT(*) AS n, COALESCE(SUM(id),0) AS i FROM books_journal WHERE project_id=?', [t.projectId]),
    await q('SELECT COUNT(*) AS n, COALESCE(SUM(debit_cents),0) AS d, COALESCE(SUM(credit_cents),0) AS c FROM books_journal_lines WHERE project_id=?', [t.projectId]),
    await q('SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=?', [t.workspaceId]),
    await q('SELECT accounting_basis, fiscal_year_start FROM books_settings WHERE project_id=?', [t.projectId]),
  ]);
  const before = await snap();
  for (const slug of ALL_PAGES) for (const basis of ['cash', 'accrual']) assert.equal((await t.b.get(t.url(slug, `${yr}&basis=${basis}`))).statusCode, 200, slug);
  assert.equal((await t.b.get(`/books/reports/pack/${t.projectId}.pdf`)).statusCode, 200);
  assert.equal(await snap(), before);
});

// ---- the pack prints the statements' own numbers ----
const { inflateSync } = await import('node:zlib');
function pdfStrings(buf) {
  const s = Buffer.from(buf).toString('latin1'); const out = []; const re = /stream\r?\n/g; let m;
  while ((m = re.exec(s))) {
    const a = re.lastIndex; const b = s.indexOf('endstream', a); if (b < 0) break;
    let txt = null;
    for (const cut of [0, 1, 2]) { try { txt = inflateSync(Buffer.from(s.slice(a, b - cut), 'latin1')).toString('latin1'); break; } catch { /* next */ } }
    if (!txt) continue;
    for (const h of txt.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(h[1], 'hex').toString('latin1'));
    for (const l of txt.matchAll(/\(((?:[^()\\]|\\.)*)\)\s*Tj/g)) out.push(l[1]);
  }
  return out;
}

test('the management pack prints the statements own figures (net income, assets, cash change, open A/R) on each basis', async () => {
  const t = await seedBook(app, 'packfig@example.com');
  const { profitAndLoss, balanceSheet, cashFlow } = await import('../src/books/financials.js');
  const { arAging, apAging } = await import('../src/books/agings.js');
  const { dollars } = await import('../src/books/charts.js');
  for (const basis of ['accrual', 'cash']) {
    const f = { from: '2026-01-01', to: '2026-12-31', basis };
    const bytes = await pack.packPdf(t.s, { ...f, bookName: 'Book' });
    const text = pdfStrings(bytes);
    assert.ok(text.length > 40, `${basis}: text found in the pack (${text.length})`);
    const pl = await profitAndLoss(t.s, f); const bs = await balanceSheet(t.s, { asOf: f.to, basis }); const cf = await cashFlow(t.s, f);
    const ar = await arAging(t.s, { asOf: f.to }); const ap = await apAging(t.s, { asOf: f.to });
    for (const [what, cents] of [['net income', pl.net_income], ['income', pl.total_income], ['total assets', bs.total_assets], ['net change in cash', cf.net_change], ['open A/R', ar.total], ['open A/P', ap.total]]) {
      assert.ok(text.includes(`$${dollars(cents)}`), `${basis}: the pack shows ${what} $${dollars(cents)}`);
    }
  }
  const acc = pdfStrings(await pack.packPdf(t.s, { from: '2026-01-01', to: '2026-12-31', basis: 'accrual', bookName: 'Book' }));
  assert.ok(acc.includes('$1,750.00') && !acc.includes('$693.40'), 'accrual net income, not the cash one');
});

test('an empty book renders every page and the pack with zeros; a book not started says so (pack 409); no crash on either', async () => {
  const { emptyBook } = await import('./books-fixture.js');
  const t = await emptyBook(app, 'emptypages@example.com');
  for (const slug of ALL_PAGES) {
    const r = await t.b.get(t.url(slug, `${yrA}&as_of=2026-12-31`));
    assert.equal(r.statusCode, 200, slug);
    assert.equal(r.json().state, 'ok', slug);
  }
  const bs = await t.read('balance-sheet', '&as_of=2026-12-31&basis=accrual');
  assert.equal(bs.extra.balanced, true);
  assert.equal(bs.tables[0].rows.find((r) => r.line === 'Total Assets').amount, '0.00');
  assert.equal((await t.b.get(`/books/reports/pack/${t.projectId}.pdf?from=2026-01-01&to=2026-12-31`)).statusCode, 200);
  await q('UPDATE books_settings SET backfill_from=NULL WHERE project_id=?', [t.projectId]);
  const r = await t.b.get(t.url('profit-loss', yrA));
  assert.equal(r.json().state, 'empty');
  assert.match(r.json().message, /Start this book first/);
  assert.equal((await t.b.get(`/books/reports/pack/${t.projectId}.pdf`)).statusCode, 409);
});
