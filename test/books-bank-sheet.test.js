// test/books-bank-sheet.test.js — the Bank Feed tab (migration 233, src/books/bank-sheet.js) against a FAKE Google
// Sheets/Drive layer. Never touches a real sheet. Covers: owner-only enable, the tab created by RankHub with every line,
// a quiet second pass, a sheet Category edit applied through the Bank Review code (a real ledger entry), Status "new"
// undoing it, read-only cells put back, a refused value, both-sides conflict (RankHub wins), RankHub changes pushed,
// new imports appended, the enabler's permissions, Google backoff, and the activity trail.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { makeBook, memberWith, csv, bankFor, importCsv, lineId } = await import('./books-p4-fixture.js');
const feed = await import('../src/books/bank-sheet.js');
const review = await import('../src/books/bank-review.js');

const SHEET_ID = '1FakeRoofingBooksSheetId_ForTestsOnly_000';
const TITLE = 'Bank Feed – Chase ...9223';

// A fake spreadsheet: tabs as 2-D arrays of what the sheet shows. USER_ENTERED is imitated: a leading ' is dropped,
// "45.10" shows as 45.1, null cells are left alone. The Drive version bumps on every write.
class FakeSheet {
  constructor() { this.tabs = { 'Master List': [['Job ID', 'Customer Name']] }; this.ids = { 'Master List': 0 }; this.rows = { 'Master List': 1000 }; this.version = 1; this.calls = []; this.fails = []; this.structures = []; }
  failNext(status, retryAfter = 0) { this.fails.push({ status, retryAfter }); }
  col(header, tab = TITLE) { return this.tabs[tab][0].indexOf(header); }
  rowOf(id, tab = TITLE) { return this.tabs[tab].findIndex((r, i) => i > 0 && String(r[0]) === String(id)) + 1; }
  get(id, header) { return String(this.tabs[TITLE][this.rowOf(id) - 1][this.col(header)] ?? ''); }
  set(id, header, value) { const r = this.rowOf(id); const t = this.tabs[TITLE]; while (t[r - 1].length <= this.col(header)) t[r - 1].push(''); t[r - 1][this.col(header)] = value; this.version += 1; }
  count(kind) { return this.calls.filter((c) => c === kind).length; }
  http = async (url, opts = {}) => {
    const u = new URL(url);
    const res = (status, body, ra = 0) => ({ ok: status < 400, status, json: async () => body, headers: { get: (h) => (h === 'retry-after' && ra ? String(ra) : null) } });
    const kind = u.hostname.includes('www.googleapis.com') ? 'version' : u.pathname.endsWith('values:batchGet') ? 'batchGet' : u.pathname.endsWith('values:batchUpdate') ? 'values' : u.pathname.endsWith(':batchUpdate') ? 'structure' : 'meta';
    this.calls.push(kind);
    if (this.fails.length) { const f = this.fails.shift(); return res(f.status, { error: { message: 'Quota exceeded' } }, f.retryAfter); }
    if (kind === 'version') return res(200, { version: String(this.version) });
    if (kind === 'meta') return res(200, { sheets: Object.keys(this.tabs).map((t) => ({ properties: { title: t, sheetId: this.ids[t], gridProperties: { rowCount: this.rows[t], columnCount: 26 } } })) });
    if (kind === 'batchGet') {
      const trim = (row) => { const a = row.map((c) => (c == null ? '' : String(c))); while (a.length && a[a.length - 1] === '') a.pop(); return a; };
      return res(200, { valueRanges: u.searchParams.getAll('ranges').map((r) => ({ values: (this.tabs[r.replace(/^'|'$/g, '').replace(/''/g, "'")] || []).map(trim) })) });
    }
    const body = JSON.parse(opts.body);
    if (kind === 'structure') {
      const replies = [];
      for (const rq of body.requests) {
        this.structures.push(Object.keys(rq)[0]);
        if (rq.addSheet) { const t = rq.addSheet.properties.title; this.tabs[t] = []; this.ids[t] = 77; this.rows[t] = rq.addSheet.properties.gridProperties.rowCount; replies.push({ addSheet: { properties: { sheetId: 77, title: t } } }); }
        else if (rq.appendDimension) { const t = Object.keys(this.ids).find((k) => this.ids[k] === rq.appendDimension.sheetId); this.rows[t] += rq.appendDimension.length; replies.push({}); }
        else replies.push({});
      }
      this.version += 1;
      return res(200, { replies });
    }
    assert.equal(body.valueInputOption, 'USER_ENTERED');
    for (const d of body.data) {
      const m = d.range.match(/^'((?:[^']|'')+)'!([A-Z]+)(\d+):([A-Z]+)(\d+)$/);
      const tab = m[1].replace(/''/g, "'"); const r1 = Number(m[3]);
      assert.ok(Number(m[5]) <= this.rows[tab], `write past the grid (${d.range}, ${this.rows[tab]} rows)`);
      const t = this.tabs[tab];
      d.values.forEach((vals, i) => {
        while (t.length < r1 + i) t.push([]);
        const row = t[r1 + i - 1];
        vals.forEach((v, c) => {
          if (v === null) return;
          let s = String(v);
          if (s.startsWith("'")) s = s.slice(1); else if (/^-?\d+\.\d+$/.test(s)) s = String(Number(s));
          while (row.length <= c) row.push('');
          row[c] = s;
        });
      });
    }
    this.version += 1;
    return res(200, { totalUpdatedCells: body.data.length });
  };
}

let app; let fake;
const logs = [];
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables();
  fake = new FakeSheet(); logs.length = 0;
  feed.configureBankSheet({ http: fake.http, token: async () => 'fake-token', now: () => new Date('2030-10-11T14:07:00Z') });
});

const STMT = csv([['2026-03-01', 'ACME ROOFING SUPPLY', '-1234.50', 'F1'], ['2026-03-02', 'CUSTOMER DEPOSIT', '2500.00', 'F2'], ['2026-03-03', 'SHELL OIL', '(45.10)', 'F3']]);
const post = async (b, url, body) => { const r = await b.post(url, body); return { status: r.statusCode, vm: /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };
const pass = (t, bank) => feed.syncFeed({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, bank, { force: true, log: (l, m) => logs.push(`${l} ${m}`) });
async function setUp(email) {
  const t = await makeBook(email, { app });
  const bank = await bankFor(t, '1000', { name: 'Chase', last4: '9223' });
  await importCsv(t, bank, STMT);
  const r = await post(t.b, t.url('bank'), { action: 'sheet-enable', bank_account_id: bank, sheet_url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit` });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.vm.error, undefined, JSON.stringify(r.vm.error));
  return { ...t, bank, enable: r.vm.result };
}
const acts = (t, action) => q('SELECT * FROM crm_activity WHERE project_id=? AND action=? ORDER BY id', [t.projectId, action]);

test('enable (owner) creates the tab with a header and every line; a second pass writes nothing; status shows on the Bank page', async () => {
  const t = await setUp('feed@example.com');
  assert.equal(t.enable.tab_title, TITLE);
  assert.equal(t.enable.sync.appended, 3);
  assert.equal(t.enable.sync.created, true);
  const tab = fake.tabs[TITLE];
  assert.deepEqual(tab[0], feed.COLUMNS.map((c) => c[1]));
  assert.equal(tab.length, 4);
  const f3 = await lineId(t, 'F3');
  assert.deepEqual([fake.get(f3, 'Date'), fake.get(f3, 'Money Out'), fake.get(f3, 'Payee'), fake.get(f3, 'Status')], ['3/3/2026', '45.1', 'SHELL OIL', 'new']);
  assert.equal(fake.get(await lineId(t, 'F2'), 'Money In'), '2500');
  assert.ok(fake.structures.includes('setDataValidation') && fake.structures.includes('addProtectedRange'));
  const writes = fake.count('values');
  const again = await pass(t, t.bank);
  assert.deepEqual([again.appended, again.updated, again.applied], [0, 0, 0]);
  assert.equal(fake.count('values'), writes, 'nothing changed, nothing written');
  const page = await t.read('bank');
  assert.deepEqual(page.extra.sheets.map((s) => [s.bank_account_id, s.enabled, s.tab_title]), [[t.bank, true, TITLE]]);
  const unchanged = await feed.syncFeed({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, t.bank, {});
  assert.equal(unchanged.skipped, 'unchanged', 'no Drive change and no RankHub change: no read');
});

test('a Category typed in the sheet adds the line through the Bank Review code; Status "new" undoes it', async () => {
  const t = await setUp('feed-add@example.com');
  const f3 = await lineId(t, 'F3');
  fake.set(f3, 'Category', '6150 Fuel');
  const r = await pass(t, t.bank);
  assert.equal(r.applied, 1, JSON.stringify(r));
  const line = await one('SELECT * FROM books_bank_lines WHERE id=?', [f3]);
  assert.deepEqual([line.status, line.match_kind], ['added', 'add']);
  const entry = await q('SELECT a.number, l.debit_cents, l.credit_cents FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id WHERE l.journal_id=? ORDER BY l.id', [line.journal_id]);
  assert.deepEqual(entry.map((e) => [e.number, Number(e.debit_cents), Number(e.credit_cents)]), [['6150', 4510, 0], ['1000', 0, 4510]]);
  assert.deepEqual([fake.get(f3, 'Status'), fake.get(f3, 'Category')], ['added', '6150 Fuel']);
  assert.equal((await acts(t, 'books.bank.sheet.applied')).length, 1);
  fake.set(f3, 'Status', 'new');
  const u = await pass(t, t.bank);
  assert.equal(u.applied, 1);
  assert.equal((await one('SELECT status FROM books_bank_lines WHERE id=?', [f3])).status, 'new');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE reversal_of_id=?', [line.journal_id])).n), 1, 'Undo reversed the entry');
  assert.deepEqual([fake.get(f3, 'Status'), fake.get(f3, 'Category')], ['new', '']);
});

test('read-only cells are put back and logged; a bad Status or Category is refused and put back; nothing posts', async () => {
  const t = await setUp('feed-ro@example.com');
  const f1 = await lineId(t, 'F1');
  fake.set(f1, 'Payee', 'SOMEONE ELSE');
  fake.set(f1, 'Money Out', '1');
  const r = await pass(t, t.bank);
  assert.equal(r.restored, 1);
  assert.deepEqual([fake.get(f1, 'Payee'), fake.get(f1, 'Money Out')], ['ACME ROOFING SUPPLY', '1234.5']);
  assert.equal((await acts(t, 'books.bank.sheet.restored')).length, 1);
  fake.set(f1, 'Status', 'paid');
  const b = await pass(t, t.bank);
  assert.equal(b.refused, 1);
  assert.equal(fake.get(f1, 'Status'), 'new');
  fake.set(f1, 'Category', '9999 Nope');
  const c = await pass(t, t.bank);
  assert.equal(c.refused, 1);
  assert.equal(fake.get(f1, 'Category'), '');
  const why = await acts(t, 'books.bank.sheet.refused');
  assert.match(why[1].detail, /not an account of this book/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [t.projectId])).n), 0);
});

test('RankHub changes go to the sheet; both sides changed = RankHub wins; a draft Note on a new line stays; new imports are appended', async () => {
  const t = await setUp('feed-push@example.com');
  const [f1, f2, f3] = [await lineId(t, 'F1'), await lineId(t, 'F2'), await lineId(t, 'F3')];
  await review.excludeLine(t.s, { line_id: f2, reason: 'owner draw' });
  const p = await pass(t, t.bank);
  assert.equal(p.updated, 1);
  assert.deepEqual([fake.get(f2, 'Status'), fake.get(f2, 'Note')], ['excluded', 'owner draw']);
  // Both sides: the sheet says Category, RankHub excluded it meanwhile.
  fake.set(f3, 'Category', '6150 Fuel');
  await review.excludeLine(t.s, { line_id: f3, reason: 'dup' });
  const c = await pass(t, t.bank);
  assert.equal(c.conflicts, 1);
  assert.deepEqual([fake.get(f3, 'Status'), fake.get(f3, 'Category')], ['excluded', '']);
  assert.equal((await one('SELECT status FROM books_bank_lines WHERE id=?', [f3])).status, 'excluded');
  fake.set(f1, 'Note', 'ask Russ');
  const d = await pass(t, t.bank);
  assert.equal(d.applied, 1, 'a Note on a new line is saved on the line');
  assert.deepEqual([(await one('SELECT status, note FROM books_bank_lines WHERE id=?', [f1])).status, (await one('SELECT note FROM books_bank_lines WHERE id=?', [f1])).note], ['new', 'ask Russ']);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [t.projectId])).n), 0, 'a note posts nothing');
  fake.set(f1, 'Note', '');
  assert.equal((await pass(t, t.bank)).applied, 1);
  assert.equal((await one('SELECT note FROM books_bank_lines WHERE id=?', [f1])).note, '', 'clearing the cell clears the note');
  fake.set(f1, 'Job ID', '26-99-Draft');
  const dr = await pass(t, t.bank);
  assert.equal(dr.drafts, 1);
  assert.equal(fake.get(f1, 'Job ID'), '26-99-Draft');
  assert.equal((await pass(t, t.bank)).updated, 0, 'the draft is not overwritten on the next pass');
  await importCsv(t, t.bank, csv([['2026-03-09', 'NEW VENDOR', '-12.00', 'F9']]));
  const n = await pass(t, t.bank);
  assert.equal(n.appended, 1);
  assert.equal(fake.get(await lineId(t, 'F9'), 'Payee'), 'NEW VENDOR');
});

test('permissions: only books.close turns it on; sheet edits run with the enabler\'s permissions', async () => {
  const t = await setUp('feed-perm@example.com');
  const editor = await memberWith(app, t, ['books.view', 'money.view', 'books.edit'], 'editor-feed@example.com');
  assert.equal((await post(editor.b, t.url('bank'), { action: 'sheet-enable', bank_account_id: t.bank })).status, 403);
  assert.equal((await post(editor.b, t.url('bank'), { action: 'sheet-sync', bank_account_id: t.bank })).status, 200, 'books.edit may run a pass');
  const viewer = await memberWith(app, t, ['books.view', 'money.view'], 'viewer-feed@example.com');
  await q('UPDATE books_bank_sheets SET enabled_by=? WHERE project_id=?', [viewer.userId, t.projectId]);
  const f3 = await lineId(t, 'F3');
  fake.set(f3, 'Category', '6150 Fuel');
  const r = await pass(t, t.bank);
  assert.equal(r.refused, 1);
  assert.match((await acts(t, 'books.bank.sheet.refused'))[0].detail, /books\.edit/);
  assert.equal((await one('SELECT status FROM books_bank_lines WHERE id=?', [f3])).status, 'new');
});

test('Google 429 backs off; disable stops it; logs carry no payee', async () => {
  const t = await setUp('feed-429@example.com');
  fake.failNext(429, 120);
  const r = await pass(t, t.bank);
  assert.equal(r.backoff_s, 120);
  const st = await one('SELECT * FROM books_bank_sheets WHERE project_id=?', [t.projectId]);
  assert.ok(st.next_try_at && st.last_error);
  assert.equal((await feed.syncFeed({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, t.bank, {})).skipped, 'backoff');
  assert.equal((await post(t.b, t.url('bank'), { action: 'sheet-disable', bank_account_id: t.bank })).status, 200);
  assert.equal((await pass(t, t.bank)).skipped, 'disabled');
  assert.equal(await feed.ensureBankSheetJobs(), 0);
  assert.ok(!logs.some((l) => /SHELL|ACME|DEPOSIT/.test(l)), 'no payee in logs');
});
