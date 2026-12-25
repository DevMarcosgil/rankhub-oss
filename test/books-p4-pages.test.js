// test/books-p4-pages.test.js — Books PR 4 Task 7: the five Bank pages (JSON and HTML), the preview -> commit round trip,
// the review and reconcile actions through the browser, the CSV export, the spec paths, the gates (money.view,
// books.edit, books.close, the locked app) and the Books Home tile.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { makeBook, memberWith, session, csv, manual } = await import('./books-p4-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const PAGES = ['bank', 'bank-import', 'bank-review', 'bank-rules', 'bank-reconcile'];
const post = async (b, url, body) => { const r = await b.post(url, body); return { status: r.statusCode, vm: r.statusCode < 500 && /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };
async function withBank(email) {
  const t = await makeBook(email, { app });
  const r = await post(t.b, t.url('bank'), { action: 'add-bank-account', account_id: await t.acct('1000'), name: 'Operating' });
  assert.equal(r.status, 200, r.body);
  return { ...t, bank: Number(r.vm.result.id) };
}
const STMT = csv([['2026-03-01', 'ACME ROOFING SUPPLY', '-1234.50', 'F1'], ['2026-03-02', 'CUSTOMER DEPOSIT', '2500.00', 'F2'], ['2026-03-03', 'SHELL OIL', '(45.10)', 'F3']]);

test('the five pages answer JSON and HTML with the Bank sub-tabs; the spec paths and /books/deposits redirect', async () => {
  const t = await withBank('pages@example.com');
  for (const slug of PAGES) {
    const vm = await t.read(slug, `&bank_account_id=${t.bank}`);
    assert.equal(vm.state, 'ok', slug);
    assert.deepEqual(vm.head.tabs.map((x) => x.label), ['Accounts', 'Import', 'Review', 'Rules', 'Reconcile'], slug);
    const html = await t.b.get(`/books/${slug}?project=${t.projectId}&bank_account_id=${t.bank}`);
    assert.equal(html.statusCode, 200, slug);
    assert.doesNotMatch(html.body, /This tool hit an error/, slug);
  }
  const bank = await t.read('bank');
  assert.deepEqual([bank.extra.accounts.length, bank.extra.accounts[0].name, bank.extra.free.map((a) => a.number)], [1, 'Operating', ['1010', '2100']]);
  for (const [path, to] of [['/books/bank/rules', '/books/bank-rules'], ['/books/deposits', '/books/deposit'], [`/books/bank/${t.bank}/import`, `/books/bank-import?project=${t.projectId}&bank_account_id=${t.bank}`], [`/books/bank/${t.bank}/review`, `/books/bank-review?project=${t.projectId}&bank_account_id=${t.bank}`], [`/books/bank/${t.bank}/reconcile`, `/books/bank-reconcile?project=${t.projectId}&bank_account_id=${t.bank}`]]) {
    const r = await t.b.get(`${path}${path.includes('?') ? '&' : '?'}project=${t.projectId}`);
    assert.equal(r.statusCode, 302, path);
    assert.equal(decodeURIComponent(r.headers.location), to.includes('?') ? to : `${to}?project=${t.projectId}`, path);
  }
  const reg = await t.b.get(`/books/bank/${t.bank}?project=${t.projectId}`);
  assert.equal(reg.statusCode, 302);
  assert.equal(reg.headers.location, `/books/account?project=${t.projectId}&id=${await t.acct('1000')}&basis=cash`, 'the bank account register is the ledger register of its account');
  assert.equal((await t.b.get(`/books/bank/999999?project=${t.projectId}`)).statusCode, 404);
});

test('import through the page: preview renders on the same page and writes nothing; commit lands the lines; the review page shows candidates one / several / none; Match, Add and Exclude are clicks; CSV export', async () => {
  const t = await withBank('flow@example.com');
  await manual(t, '2026-03-02', 'Owner put money in', '1000', '3100', 250000);
  const pv = await post(t.b, t.url('bank-import'), { action: 'preview', bank_account_id: t.bank, text: STMT, statement_format: 'auto', has_header: '1' });
  assert.equal(pv.status, 200, pv.body);
  assert.deepEqual([pv.vm.extra.preview.counts.new, pv.vm.extra.preview.format, pv.vm.redirect], [3, 'csv', undefined], 'a preview is a read step, not a redirect');
  const pvHtml = await t.b.post(`/books/bank-import?project=${t.projectId}`, { action: 'preview', bank_account_id: t.bank, text: STMT, statement_format: 'auto', has_header: '1' });
  assert.equal(pvHtml.statusCode, 200, 'the browser preview renders on the same page');
  assert.match(pvHtml.body, /data-preview/); assert.match(pvHtml.body, /data-commit-form/); assert.doesNotMatch(pvHtml.body, /This tool hit an error/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId])).n), 0);
  const ci = await post(t.b, t.url('bank-import'), { action: 'commit', bank_account_id: t.bank, text: STMT, statement_format: 'auto', has_header: '1', filename: 'march.csv' });
  assert.equal(ci.status, 200, ci.body);
  assert.deepEqual([ci.vm.result.rows_new, ci.vm.redirect], [3, `/books/bank-review?project=${t.projectId}&bank_account_id=${t.bank}&saved=commit`]);
  const imp = await t.read('bank-import', `&bank_account_id=${t.bank}`);
  assert.deepEqual([imp.extra.history.length, imp.extra.history[0].filename], [1, 'march.csv']);
  const rv = await t.read('bank-review', `&bank_account_id=${t.bank}`);
  const byPayee = Object.fromEntries(rv.extra.queue.rows.map((r) => [r.payee, r]));
  const rvHtml = await t.b.get(`/books/bank-review?project=${t.projectId}&bank_account_id=${t.bank}`);
  assert.equal(rvHtml.statusCode, 200);
  assert.match(rvHtml.body, /SHELL OIL/); assert.match(rvHtml.body, /data-candidate="ledger"/); assert.match(rvHtml.body, /data-add/); assert.doesNotMatch(rvHtml.body, /This tool hit an error/);
  assert.deepEqual(byPayee['CUSTOMER DEPOSIT'].candidates.map((c) => c.kind), ['ledger'], 'one candidate');
  assert.deepEqual(byPayee['ACME ROOFING SUPPLY'].candidates, [], 'none');
  assert.equal(rv.kpis.find((k) => k.label === 'To review').value, 3);
  const m = await post(t.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'match', line_id: byPayee['CUSTOMER DEPOSIT'].id, candidate: byPayee['CUSTOMER DEPOSIT'].candidates[0].key });
  assert.equal(m.status, 200, m.body); assert.equal(m.vm.result.status, 'matched');
  const a = await post(t.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'add', line_id: byPayee['SHELL OIL'].id, account_id: await t.acct('6150') });
  assert.equal(a.status, 200, a.body); assert.equal(a.vm.result.status, 'added');
  const x = await post(t.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'exclude', line_id: byPayee['ACME ROOFING SUPPLY'].id, reason: 'paid from the card' });
  assert.equal(x.status, 200, x.body); assert.equal(x.vm.result.status, 'excluded');
  const all = await t.read('bank-review', `&bank_account_id=${t.bank}&status=all`);
  assert.deepEqual(all.extra.queue.counts, { matched: 1, added: 1, excluded: 1 });
  assert.equal(all.tables[0].rows.length, 3);
  const home = await t.read('home');
  assert.equal(home.kpis.find((k) => k.label === 'Bank lines to review').value, 0, 'the Home tile counts the queue');
  const csvOut = await t.b.get(`/books/bank-review?format=csv&table=0&project=${t.projectId}&bank_account_id=${t.bank}&status=all`);
  assert.equal(csvOut.statusCode, 200);
  assert.match(csvOut.headers['content-type'], /text\/csv/);
  assert.match(csvOut.body, /SHELL OIL/);
  assert.match(csvOut.body, /-45\.10|45\.10/);
  const u = await post(t.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'undo', line_id: byPayee['ACME ROOFING SUPPLY'].id });
  assert.equal(u.vm.result.status, 'new');
  assert.equal((await t.read('home')).kpis.find((k) => k.label === 'Bank lines to review').value, 1);
});

test('rules through the page: save, the 90-day test renders on the same page, auto_add needs books.close, apply-rules refreshes suggestions', async () => {
  const t = await withBank('rulespage@example.com');
  // The page's 90-day test runs from the real today (no fixture clock), so the lines are dated inside that window.
  const ago = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const RECENT = csv([[ago(12), 'ACME ROOFING SUPPLY', '-1234.50', 'F1'], [ago(11), 'CUSTOMER DEPOSIT', '2500.00', 'F2'], [ago(10), 'SHELL OIL', '(45.10)', 'F3']]);
  const ci = await post(t.b, t.url('bank-import'), { action: 'commit', bank_account_id: t.bank, text: RECENT });
  assert.equal(ci.status, 200, ci.body);
  const tr = await post(t.b, t.url('bank-rules'), { action: 'test-rule', name: 'Fuel', contains: 'shell', direction: 'out', account_id: await t.acct('6150'), priority: '10' });
  assert.equal(tr.status, 200, tr.body);
  assert.deepEqual([tr.vm.extra.test.count, tr.vm.redirect, tr.vm.extra.rules.length], [1, undefined, 0], 'the test is a read step and saved nothing');
  const sv = await post(t.b, t.url('bank-rules'), { action: 'save-rule', name: 'Fuel', contains: 'shell', direction: 'out', account_id: await t.acct('6150'), priority: '10' });
  assert.equal(sv.status, 200, sv.body);
  const editor = await memberWith(app, t, ['books.view', 'money.view', 'books.edit'], 'editor@example.com');
  const no = await post(editor.b, t.url('bank-rules'), { action: 'save-rule', id: sv.vm.result.id, name: 'Fuel', contains: 'shell', direction: 'out', account_id: await t.acct('6150'), priority: '10', auto_add: '1' });
  assert.equal(no.status, 403, 'auto_add is owner-only');
  const yes = await post(t.b, t.url('bank-rules'), { action: 'save-rule', id: sv.vm.result.id, name: 'Fuel', contains: 'shell', direction: 'out', account_id: await t.acct('6150'), priority: '10', auto_add: '1' });
  assert.equal(yes.status, 200, yes.body);
  assert.equal((await t.read('bank-rules')).extra.rules[0].auto_add, true);
  const rulesHtml = await t.b.get(`/books/bank-rules?project=${t.projectId}&edit=${sv.vm.result.id}`);
  assert.equal(rulesHtml.statusCode, 200);
  assert.match(rulesHtml.body, /Edit rule/); assert.match(rulesHtml.body, new RegExp(`data-rule="${sv.vm.result.id}"`)); assert.doesNotMatch(rulesHtml.body, /This tool hit an error/);
  const trHtml = await t.b.post(`/books/bank-rules?project=${t.projectId}`, { action: 'test-rule', name: 'Fuel', contains: 'shell', direction: 'out', account_id: await t.acct('6150'), priority: '10' });
  assert.equal(trHtml.statusCode, 200); assert.match(trHtml.body, /data-rule-test/); assert.doesNotMatch(trHtml.body, /This tool hit an error/);
  const ap = await post(t.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'apply-rules' });
  assert.equal(ap.status, 200, ap.body);
  const rv = await t.read('bank-review', `&bank_account_id=${t.bank}`);
  assert.equal(rv.extra.queue.rows.find((r) => r.payee === 'SHELL OIL').rule.name, 'Fuel');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [t.projectId])).n), 0, 'apply-rules only suggests');
  const del = await post(t.b, t.url('bank-rules'), { action: 'delete-rule', id: sv.vm.result.id });
  assert.equal(del.status, 200);
  assert.equal((await t.read('bank-rules')).extra.rules.length, 0);
});

test('reconcile through the page: start, tick, Finish refused off zero and for a member without books.close, Finish at zero, the history', async () => {
  const t = await withBank('reconpage@example.com');
  await manual(t, '2026-03-02', 'Deposit', '1000', '3100', 100000);
  await manual(t, '2026-03-05', 'Supplies', '6150', '1000', 20000);
  const st = await post(t.b, t.url('bank-reconcile', `&bank_account_id=${t.bank}`), { action: 'start', statement_end_on: '2026-03-31', ending_balance: '800.00' });
  assert.equal(st.status, 200, st.body);
  let v = (await t.read('bank-reconcile', `&bank_account_id=${t.bank}`)).extra.v;
  assert.deepEqual([v.rec.difference_cents, v.lines.length, v.rec.balanced], [80000, 2, false]);
  const tk = await post(t.b, t.url('bank-reconcile', `&bank_account_id=${t.bank}`), { action: 'tick', reconciliation_id: v.rec.id, tick: v.lines.map((l) => l.id), listed: v.lines.map((l) => l.id).join(',') });
  assert.equal(tk.status, 200, tk.body);
  v = (await t.read('bank-reconcile', `&bank_account_id=${t.bank}`)).extra.v;
  assert.deepEqual([v.rec.difference_cents, v.rec.balanced], [0, true]);
  const editor = await memberWith(app, t, ['books.view', 'money.view', 'books.edit'], 'editor2@example.com');
  assert.equal((await post(editor.b, t.url('bank-reconcile', `&bank_account_id=${t.bank}`), { action: 'finish', reconciliation_id: v.rec.id })).status, 403, 'finish is books.close');
  await q('UPDATE books_reconciliations SET ending_balance_cents=80001 WHERE id=?', [v.rec.id]);
  const off = await post(t.b, t.url('bank-reconcile', `&bank_account_id=${t.bank}`), { action: 'finish', reconciliation_id: v.rec.id });
  assert.equal(off.status, 409, off.body);
  assert.match(off.vm.flash, /Finish needs exactly \$0\.00/);
  await q('UPDATE books_reconciliations SET ending_balance_cents=80000 WHERE id=?', [v.rec.id]);
  const fin = await post(t.b, t.url('bank-reconcile', `&bank_account_id=${t.bank}`), { action: 'finish', reconciliation_id: v.rec.id });
  assert.equal(fin.status, 200, fin.body);
  v = (await t.read('bank-reconcile', `&bank_account_id=${t.bank}`)).extra.v;
  assert.deepEqual([v.rec, v.history.length, v.history[0].status, v.can_undo_id], [null, 1, 'finished', v.history[0].id]);
  assert.equal((await t.read('bank')).extra.accounts[0].reconciled_through, '2026-03-31');
  const html = await t.b.get(`/books/bank-reconcile?project=${t.projectId}&bank_account_id=${t.bank}`);
  assert.match(html.body, /Undo reconciliation/);
});

test('gates: books.view without money.view is denied every bank page; money.view without books.edit cannot import or add; a workspace without Books gets 403', async () => {
  const t = await withBank('gates@example.com');
  const reader = await memberWith(app, t, ['books.view'], 'reader@example.com');
  for (const slug of PAGES) {
    const r = await reader.b.get(t.url(slug, `&bank_account_id=${t.bank}`));
    assert.equal(r.statusCode, 403, slug);
    assert.equal(r.json().denied, 'money.view', slug);
    assert.doesNotMatch(r.body, /\d+\.\d{2}/, `${slug}: no amount in a denied reply`);
  }
  const viewer = await memberWith(app, t, ['books.view', 'money.view'], 'viewer@example.com');
  assert.equal((await viewer.b.get(t.url('bank-review', `&bank_account_id=${t.bank}`))).statusCode, 200);
  assert.equal((await post(viewer.b, t.url('bank-import'), { action: 'commit', bank_account_id: t.bank, text: STMT })).status, 403);
  assert.equal((await post(viewer.b, t.url('bank-import'), { action: 'preview', bank_account_id: t.bank, text: STMT })).status, 403);
  assert.equal((await post(viewer.b, t.url('bank'), { action: 'add-bank-account', account_id: await t.acct('1010') })).status, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId])).n), 0);
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'locked@example.com', password: 'longenough123', workspaceName: 'Locked', plan: 'pro' });
  const pid = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'L', 'locked.example'])).insertId);
  const lb = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  assert.equal((await lb.get(`/books/bank?format=json&project=${pid}`)).statusCode, 403);
  assert.equal((await lb.get(`/books/bank/${t.bank}?project=${pid}`)).statusCode, 403, 'the spec path is behind requireApp too');
  const o = await makeBook('other@example.com', { app });
  assert.equal((await o.b.get(`/books/bank/${t.bank}?project=${o.projectId}`)).statusCode, 404, 'another workspace\'s bank account');
  assert.equal((await o.b.get(o.url('bank-review', `&bank_account_id=${t.bank}`))).statusCode, 200, 'a foreign id falls back to the book\'s own first account');
  assert.equal((await o.b.get(o.url('bank-review', `&bank_account_id=${t.bank}`))).json().extra.queue, null);
});

test('paying a bill or expense from a bank line needs money.edit, and an assigned-only role neither sees nor pays bills on jobs it cannot open', async () => {
  const t = await withBank('paygate@example.com');
  const fstore = await import('../src/field/store.js');
  const { tx: txn } = await import('../src/crm/store.js');
  const mine = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  const hidden = await fstore.createJobTx(t.s, { customer_name: 'Bo Diaz' });
  const billMine = await fstore.addAp(t.s, { job_id: mine.id, supplier: 'Mine Supply', amount: '480.00', invoice_date: '2026-03-01', invoice_no: 'M-1' });
  const billHidden = await fstore.addAp(t.s, { job_id: hidden.id, supplier: 'Hidden Supply', amount: '480.00', invoice_date: '2026-03-01', invoice_no: 'H-1' });
  const exp = await txn((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Co', amount: '1250.00', invoice_date: '2026-03-01' }));
  const ci = await post(t.b, t.url('bank-import'), { action: 'commit', bank_account_id: t.bank, text: csv([['2026-03-05', 'SUPPLY CHECK', '-480.00', 'P1'], ['2026-03-06', 'SUPPLY CHECK 2', '-480.00', 'P2'], ['2026-03-06', 'OFFICE CO', '-1250.00', 'E1']]) });
  assert.equal(ci.status, 200, ci.body);
  const lid = async (fitid) => Number((await one('SELECT id FROM books_bank_lines WHERE project_id=? AND fitid=?', [t.projectId, fitid])).id);
  const review = async (m) => (await m.b.get(t.url('bank-review', `&bank_account_id=${t.bank}`))).json().extra.queue.rows;
  const unpaid = async (table, id) => (await one(`SELECT paid_at FROM ${table} WHERE id=?`, [id])).paid_at == null;

  // books.edit + money.view, no money.edit: no bill or expense proposals, and a posted candidate is refused
  const editor = await memberWith(app, t, ['books.view', 'money.view', 'books.edit'], 'nomoneyedit@example.com');
  const rows = await review(editor);
  assert.deepEqual(rows.flatMap((r) => r.candidates.map((c) => c.kind)).filter((k) => k === 'bill' || k === 'expense'), [], 'nothing to pay is proposed');
  const nb = await post(editor.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'match', line_id: await lid('P1'), candidate: `bill:${billMine.id}` });
  assert.equal(nb.status, 403, nb.body);
  const ne = await post(editor.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'match', line_id: await lid('E1'), candidate: `expense:${exp.id}` });
  assert.equal(ne.status, 403, ne.body);
  assert.ok(await unpaid('field_ap', billMine.id) && await unpaid('field_company_expenses', exp.id), 'nothing was paid');

  // assigned-only with money.edit: only the assigned job's bill is proposed; the hidden job's bill answers 404
  const crew = await memberWith(app, t, ['books.view', 'money.view', 'money.edit', 'books.edit', 'jobs.view', 'jobs.assigned_only'], 'assigned@example.com');
  await q('INSERT INTO field_job_assignments (workspace_id, project_id, job_id, user_id) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, mine.id, crew.userId]);
  const crewRows = await review(crew);
  const offered = crewRows.flatMap((r) => r.candidates).filter((c) => c.kind === 'bill' || c.kind === 'expense').map((c) => c.key);
  assert.ok(offered.includes(`bill:${billMine.id}`), 'the assigned job bill is offered');
  assert.ok(!offered.includes(`bill:${billHidden.id}`), 'the hidden job bill is not offered');
  assert.ok(!offered.includes(`expense:${exp.id}`), 'company expenses are hidden from an assigned-only role, as on Open Items');
  const hb = await post(crew.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'match', line_id: await lid('P2'), candidate: `bill:${billHidden.id}` });
  assert.equal(hb.status, 404, hb.body);
  assert.ok(await unpaid('field_ap', billHidden.id), 'the hidden job bill stays unpaid');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE project_id=? AND job_id=? AND said LIKE '%from bank import%'", [t.projectId, hidden.id])).n), 0, 'no Job Log line on the hidden job');
  const ok1 = await post(crew.b, t.url('bank-review', `&bank_account_id=${t.bank}`), { action: 'match', line_id: await lid('P1'), candidate: `bill:${billMine.id}` });
  assert.equal(ok1.status, 200, ok1.body);
  assert.ok(!(await unpaid('field_ap', billMine.id)), 'the assigned job bill is paid');
});

test('Past imports carries a Delete button; delete-import through the page removes the import and its lines for a re-import', async () => {
  const t = await withBank('delimp@example.com');
  const text = csv([['2026-03-01', 'ACME', '-10.00', 'Q1']]);
  const ci = await post(t.b, t.url('bank-import'), { action: 'commit', bank_account_id: t.bank, text });
  assert.equal(ci.status, 200, ci.body);
  const html = await t.b.get(`/books/bank-import?project=${t.projectId}&bank_account_id=${t.bank}`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /data-delete-import/); assert.doesNotMatch(html.body, /This tool hit an error/);
  const viewer = await memberWith(app, t, ['books.view', 'money.view'], 'delviewer@example.com');
  const no = await post(viewer.b, t.url('bank-import'), { action: 'delete-import', import_id: ci.vm.result.import_id });
  assert.equal(no.status, 403);
  const del = await post(t.b, t.url('bank-import'), { action: 'delete-import', import_id: ci.vm.result.import_id });
  assert.equal(del.status, 200, del.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId])).n), 0);
  const again = await post(t.b, t.url('bank-import'), { action: 'commit', bank_account_id: t.bank, text, map_flip: '1' });
  assert.equal(again.status, 200, again.body);
  assert.equal(Number((await one('SELECT amount_cents FROM books_bank_lines WHERE project_id=?', [t.projectId])).amount_cents), 1000);
});

test('reconcile page in a closed period: the adjustment and Undo forms carry a closed-period reason that reaches the ledger', async () => {
  const t = await withBank('reconclosed@example.com');
  const ledger = await import('../src/books/ledger.js');
  await manual(t, '2026-03-02', 'Deposit', '1000', '3100', 100000);
  const u = t.url('bank-reconcile', `&bank_account_id=${t.bank}`);
  assert.equal((await post(t.b, u, { action: 'start', statement_end_on: '2026-03-31', ending_balance: '999.25' })).status, 200);
  let v = (await t.read('bank-reconcile', `&bank_account_id=${t.bank}`)).extra.v;
  assert.equal((await post(t.b, u, { action: 'tick', reconciliation_id: v.rec.id, tick: v.lines.map((l) => l.id), listed: v.lines.map((l) => l.id).join(',') })).status, 200);
  await ledger.setClosingDate(t.s, { closing_date: '2026-03-31' });
  const html = await t.b.get(`/books/bank-reconcile?project=${t.projectId}&bank_account_id=${t.bank}`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /name="override_reason"/); assert.doesNotMatch(html.body, /This tool hit an error/);
  const no = await post(t.b, u, { action: 'finish', reconciliation_id: v.rec.id, adjust: '1', adjust_reason: 'fee' });
  assert.equal(no.status, 409); assert.match(no.body, /closed-period reason/);
  const fin = await post(t.b, u, { action: 'finish', reconciliation_id: v.rec.id, adjust: '1', adjust_reason: 'fee', override_reason: 'late fee' });
  assert.equal(fin.status, 200, fin.body);
  const undoHtml = await t.b.get(`/books/bank-reconcile?project=${t.projectId}&bank_account_id=${t.bank}`);
  assert.match(undoHtml.body, /Undo reconciliation/);
  const und = await post(t.b, u, { action: 'undo', reconciliation_id: v.rec.id, override_reason: 'redo' });
  assert.equal(und.status, 200, und.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_close_overrides WHERE project_id=?', [t.projectId])).n), 2);
});
