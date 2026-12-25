// test/field.sheet-sync.test.js — two-way Roofing Books sync (migration 114, src/field/sheet-sync.js) against a FAKE
// Google Sheets/Drive HTTP layer. Never touches the real sheet. Fixture names, phones and emails are fake.
// Covers: off by default, owner/admin-only settings, dry run writes nothing, pull creates/updates jobs and lines, push
// appends/updates rows (field-level), deletions become a status / VOID, conflict rule, idempotency, Tally coexistence
// (quiet window, cell-level writes, Job ID collision), quota backoff, A/R read-only, and no PII in logs.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const org = await import('../src/field/jobs-org.js');
const sync = await import('../src/field/sheet-sync.js');
const google = await import('../src/integrations/google.js');
const team = await import('../src/field/team.js');
const imp = await import('../src/field/import.js');

const SHEET_ID = '1FakeRoofingBooksSheetId_ForTestsOnly_000';
const MASTER_H = ['Company', 'Status', 'Date Recieved', 'Date Completed', 'Job ID', 'Customer Name', 'Phone a', 'Email', 'Address', 'Type', 'Lead Source', 'Sales Rep', '(Squares)', 'Repair Description', 'Repair Price', 'GP$', 'Crew Assigned'];
const COST_H = ['Job ID', 'Date', 'Actual Revenue', 'Actual Materials', 'Sub Labor', 'Employee Labor', 'Material List', 'GM%'];
const AP_H = ['Invoice or Check #', 'Job ID', 'Supplier', 'Invoice Date', 'Amount Owed'];
const AR_H = ['Job ID', 'Date', 'Status', 'Total Contract Price', 'First Payment', 'Deductible', 'Final Payment', 'Balance Due'];
const MONEY_HEADERS = new Set(['Repair Price', 'Actual Revenue', 'Actual Materials', 'Sub Labor', 'Employee Labor', 'Amount Owed']);
const fmtMoney = v => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// A fake Google: one spreadsheet, tabs as 2-D arrays, a Drive version that bumps on every write, failure injection.
// batchUpdate imitates USER_ENTERED + the sheet's formats: a leading ' is dropped, numbers in money columns come back
// as "$1,250.00", ISO dates come back as M/D/YYYY. Trailing empty cells are trimmed like Google does.
class FakeGoogle {
  // rules (sheet-dropdowns): { tab: { header: { values, strict } | { range: 'Settings!A2:A20', strict } } }, answered as
  // data validation on every data row of that column by the includeGridData read.
  constructor(tabs, rules = {}) { this.tabs = tabs; this.rules = rules; this.version = 1; this.calls = []; this.fails = []; }
  // 'Tab'!A5:Q5 or Settings!A2:A20 -> { tab, r1, c1, r2, c2 } (1-based rows, 0-based cols; an open end = the tab's extent).
  a1(range) {
    const m = String(range).match(/^(?:'((?:[^']|'')+)'|([^'!]+))!([A-Z]+)(\d+)?(?::([A-Z]+)?(\d+)?)?$/);
    if (!m) return null;
    const tab = (m[1] || m[2]).replace(/''/g, "'"); const col = s => [...s].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    const t = this.tabs[tab] || [];
    return { tab, c1: col(m[3]), r1: Number(m[4] || 1), c2: m[5] ? col(m[5]) : col(m[3]), r2: Number(m[6] || t.length) };
  }
  grid(range) {
    const a = this.a1(range); if (!a) return null;
    const rows = [];
    for (let r = a.r1; r <= a.r2; r++) {
      const values = [];
      for (let c = a.c1; c <= a.c2; c++) {
        const rule = r > 1 ? this.rules[a.tab]?.[this.tabs[a.tab]?.[0]?.[c]] : null;
        if (!rule) { values.push({}); continue; }
        const cond = rule.values ? { type: 'ONE_OF_LIST', values: rule.values.map(v => ({ userEnteredValue: v })) } : { type: 'ONE_OF_RANGE', values: [{ userEnteredValue: '=' + rule.range.replace(/!([A-Z]+)(\d*)(:([A-Z]+)(\d*))?$/, (s, c1, r1, _x, c2, r2) => `!$${c1}$${r1}${c2 ? `:$${c2}${r2 ? '$' + r2 : ''}` : ''}`) }] };
        values.push({ dataValidation: { condition: cond, strict: !!rule.strict, showCustomUi: true } });
      }
      rows.push({ values });
    }
    return { properties: { title: a.tab }, data: [{ startRow: a.r1 - 1, startColumn: a.c1, rowData: rows }] };
  }
  set(tab, row, header, value) { const t = this.tabs[tab]; const c = t[0].indexOf(header); while (t.length < row) t.push([]); t[row - 1][c] = value; this.version++; }
  get(tab, row, header) { const t = this.tabs[tab]; return String(t[row - 1]?.[t[0].indexOf(header)] ?? ''); }
  rowOf(tab, code) { const t = this.tabs[tab]; const c = t[0].indexOf('Job ID'); return t.findIndex(r => String(r[c] ?? '').trim() === code) + 1; }
  failNext(n, status, retryAfter = 0) { for (let i = 0; i < n; i++) this.fails.push({ status, retryAfter }); }
  count(kind) { return this.calls.filter(c => c.kind === kind).length; }
  http = async (url, opts = {}) => {
    const u = new URL(url);
    const kind = u.hostname.includes('www.googleapis.com') ? 'version' : u.pathname.endsWith(':batchGet') ? 'batchGet' : u.pathname.endsWith(':batchUpdate') ? 'batchUpdate' : 'meta';
    this.calls.push({ kind, auth: opts.headers?.Authorization });
    const res = (status, body, ra = 0) => ({ ok: status < 400, status, json: async () => body, headers: { get: h => (h === 'retry-after' && ra ? String(ra) : null) } });
    if (this.fails.length) { const f = this.fails.shift(); return res(f.status, { error: { message: f.status === 429 ? 'Quota exceeded for quota metric Read requests' : 'Backend error' } }, f.retryAfter); }
    if (kind === 'version') return res(200, { version: String(this.version), modifiedTime: new Date().toISOString() });
    if (kind === 'meta' && u.searchParams.get('includeGridData') === 'true') return res(200, { sheets: u.searchParams.getAll('ranges').map(r => this.grid(r)).filter(Boolean) });
    if (kind === 'meta') return res(200, { properties: { title: 'Acme Roofing Roofing Books' }, sheets: Object.keys(this.tabs).map(t => ({ properties: { title: t } })) });
    if (kind === 'batchGet') {
      const ranges = u.searchParams.getAll('ranges');
      const trim = row => { const a = row.map(c => (c == null ? '' : String(c))); while (a.length && a[a.length - 1] === '') a.pop(); return a; };
      const of = r => {
        if (!r.includes('!')) return (this.tabs[r.replace(/^'|'$/g, '').replace(/''/g, "'")] || []).map(trim);
        const a = this.a1(r); if (!a) return [];
        return (this.tabs[a.tab] || []).slice(a.r1 - 1, a.r2).map(row => trim(row.slice(a.c1, a.c2 + 1)));
      };
      return res(200, { valueRanges: ranges.map(r => ({ range: r, values: of(r) })) });
    }
    const body = JSON.parse(opts.body);
    assert.equal(body.valueInputOption, 'USER_ENTERED');
    for (const d of body.data) {
      const m = d.range.match(/^'(.*)'!([A-Z]+)(\d+)$/);
      const tab = m[1].replace(/''/g, "'"); const col = [...m[2]].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1; const row = Number(m[3]);
      const t = this.tabs[tab];
      while (t.length < row) t.push([]);
      let v = String(d.values[0][0]);
      if (v.startsWith("'")) v = v.slice(1);
      else if (MONEY_HEADERS.has(t[0][col]) && /^\d+(\.\d+)?$/.test(v)) v = fmtMoney(v);
      else if (/^\d{4}-\d{2}-\d{2}$/.test(v)) { const [y, mo, da] = v.split('-'); v = `${Number(mo)}/${Number(da)}/${y}`; }
      t[row - 1][col] = v;
    }
    this.version++;
    return res(200, { totalUpdatedCells: body.data.length });
  };
}
function book() {
  return new FakeGoogle({
    'Master List': [MASTER_H,
      ['CRR', 'Sold', '9/1/2026', '', '26-10-Ashgrove', 'Ann Ashgrove', '859-555-0110', 'ann.ashgrove@example.com', '10 Fake Ln', 'Reroof', 'Referral', 'Workspace Owner', '28', 'Tear off', '$14,200.00', '=O2-0', 'Crew A'],
      ['CRR', 'Needs Bid', '9/2/2026', '', '26-11-Birchwood', 'Bo Birchwood', '859-555-0111', '', '11 Fake Ln', 'Repair', '', '', '', 'Leak', '', '', ''],
    ],
    'Job Costing': [COST_H, ['26-10-Ashgrove', '9/5/2026', '', '$3,100.00', '$2,000.00', '', '28 sq shingles', '=x']],
    'Accounts Payable': [AP_H, ['INV-1', '26-10-Ashgrove', 'Fake Supply Co', '9/6/2026', '$3,100.00']],
    'Accounts Receivable': [AR_H, ['26-10-Ashgrove', '9/20/2026', 'Partial', '$14,200.00', '$7,100.00', '', '', '$7,100.00']],
    'Settings': [['Lead Source', 'Sales Rep'], ['Referral', 'Workspace Owner'], ['Yelp', 'Jose Valle'], ['', 'Thomas White']],
  }, {
    // sheet-dropdowns: the Roofing Books' own rules (shapes from the live sheet: strict lists on Company, Status and
    // Type; Settings-range lists on Lead Source and Sales Rep; a warning-only Supplier list on A/P)
    'Master List': { Company: { values: ['CRR', 'Acme Roofing', 'Acme Property Services'], strict: true }, Status: { values: ['Needs Bid', 'Bid Submitted', 'Sold', 'Scheduled', 'In Progress', 'Completed', 'Invoiced', 'Paid', 'Canceled'], strict: true }, Type: { values: ['Repair', 'Warranty', 'Reroof'], strict: true }, 'Lead Source': { range: 'Settings!A2:A20' }, 'Sales Rep': { range: 'Settings!B2:B20' } },
    'Accounts Payable': { Supplier: { values: ['Fake Supply Co', 'ABC Supply'] } },
  });
}
const PII = ['Ann Ashgrove', 'Bo Birchwood', '859-555-0110', '859-555-0111', 'ann.ashgrove@example.com', 'Cy Cedarly', '859-555-0122', 'cy.cedarly@example.com'];

let app;
let fake;
const logs = [];
const log = (level, msg) => logs.push(`${level} ${msg}`);
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables();
  fake = book();
  logs.length = 0;
  sync.configureSheetSync({ http: fake.http, token: async () => 'fake-token', inline: false, now: () => new Date('2030-10-05T14:07:00Z') });
});

async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS sync' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'sync.example']);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId } };
}
const sys = t => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null });
async function setUp(t, extra = {}) {
  await sync.saveSettings(t.scope, { sheet_url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit`, ...extra });
  await sync.dryRun(t.scope);
  return sync.enableSync(t.scope, {});
}
const run = (t, opts = {}) => sync.syncProject(sys(t), { log, ...opts });
const job = code => one('SELECT * FROM field_jobs WHERE job_code=?', [code]);
const outbox = t => q('SELECT * FROM field_sync_outbox WHERE project_id=? ORDER BY id', [t.projectId]);
const logOf = id => q('SELECT * FROM field_log WHERE job_id=? ORDER BY id', [id]);

test('off by default: nothing is queued, scheduled or read until the owner enables it', async () => {
  const t = await tenant();
  await field.createJobTx(t.scope, { customer_name: 'Cy Cedarly', price: '500' });
  assert.equal((await outbox(t)).length, 0, 'no settings row: no outbox');
  assert.equal(await sync.ensureSheetSyncJobs(), 0);
  await sync.saveSettings(t.scope, { sheet_url: SHEET_ID });
  const st = await one('SELECT * FROM field_sync_settings WHERE project_id=?', [t.projectId]);
  assert.equal(Number(st.enabled), 0, 'saving the link does not turn it on');
  assert.deepEqual(JSON.parse(st.mapping).tabs.master, { title: 'Master List', mode: 'both' }, 'tab titles are detected from the sheet');
  assert.equal(JSON.parse(st.mapping).tabs.ar.mode, 'pull', 'A/R is read-only by default');
  await field.createJobTx(t.scope, { customer_name: 'Cy Cedarly' });
  assert.equal((await outbox(t)).length, 0, 'configured but off: still no outbox');
  assert.deepEqual(await run(t), { skipped: 'disabled' });
  await assert.rejects(sync.enableSync(t.scope, {}), /dry run first/);
  assert.equal(fake.count('batchUpdate'), 0);
});

test('only the owner or an admin can change, dry-run or enable the sync (route guard)', async () => {
  const t = await tenant();
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'member@example.com', hashPassword('longenough123'), 'Mem Ber', 'member']);
  const browser = uid => createBrowser(app, { cookie: `rh_session=${signSession({ uid, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = `/field/import?format=json&project=${t.projectId}`;
  const mem = browser(r.insertId);
  for (const action of ['sync-save', 'sync-dry-run', 'sync-enable', 'sync-disable', 'sync-now', 'sync-retry']) {
    const res = await mem.post(url, { action, sheet_url: SHEET_ID });
    assert.equal(res.statusCode, 403, `${action}: ${res.body}`);
    assert.match(res.json().error, /admin/);
  }
  assert.equal(await one('SELECT id FROM field_sync_settings WHERE project_id=?', [t.projectId]), null);
  const view = (await mem.get(url)).json();
  assert.equal(view.extra.sync.can_admin, false, 'a member sees the status, not the controls');
  const own = browser(t.userId);
  const saved = await own.post(url, { action: 'sync-save', sheet_url: SHEET_ID });
  assert.equal(saved.statusCode, 200, saved.body);
  const dry = await own.post(url, { action: 'sync-dry-run' });
  assert.equal(dry.statusCode, 200, dry.body);
  assert.equal(dry.json().extra.sync.dry_run.pull.created.length, 2);
  const en = await own.post(url, { action: 'sync-enable' });
  assert.equal(en.statusCode, 200, en.body);
  assert.equal(Number((await one('SELECT enabled FROM field_sync_settings WHERE project_id=?', [t.projectId])).enabled), 1);
  const html = await own.get(`/field/import?project=${t.projectId}`);
  assert.match(html.body, /id="sheet-sync"/);
});

// #102 review / #83: sync writes money, so a FIELD role is never enough. Crew, a custom role holding 'admin' without
// money.*, and even a member whose field role holds admin + money.* are refused on all six actions; a workspace
// admin (users.role) passes. Without money.view the panel shows the bare status (no sheet link, error text or holds)
// and the board banner names a failure without quoting it.
test('sheet sync gates: Crew and admin-without-money probes are refused; workspace admin passes; money hidden', async () => {
  const t = await tenant();
  const browser = uid => createBrowser(app, { cookie: `rh_session=${signSession({ uid, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const user = async (email, wsRole, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', wsRole]);
    if (permissions) { const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions }); await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id }); }
    return r.insertId;
  };
  const url = `/field/import?format=json&project=${t.projectId}`;
  const ACTIONS = ['sync-save', 'sync-dry-run', 'sync-enable', 'sync-disable', 'sync-now', 'sync-retry'];
  // Set up and enable as the owner, then plant an error and a held row that quote a money cell.
  const own = browser(t.userId);
  assert.equal((await own.post(url, { action: 'sync-save', sheet_url: SHEET_ID })).statusCode, 200);
  assert.equal((await own.post(url, { action: 'sync-dry-run' })).statusCode, 200);
  assert.equal((await own.post(url, { action: 'sync-enable' })).statusCode, 200);
  await q("UPDATE field_sync_settings SET last_error='Repair Price ($14,200.00) unreadable' WHERE project_id=?", [t.projectId]);
  const before = JSON.stringify(await one('SELECT spreadsheet_id, mapping, enabled, dry_run_at FROM field_sync_settings WHERE project_id=?', [t.projectId]));
  const probes = {
    crew: await user('crew@example.com', 'member', ['jobs.view', 'documents.view']),
    adminNoMoney: await user('adm@example.com', 'member', team.PERMISSIONS.filter(p => !p.startsWith('money.'))),
    fieldAdminWithMoney: await user('fam@example.com', 'member', [...team.PERMISSIONS]),
  };
  for (const [name, uid] of Object.entries(probes)) {
    const b = browser(uid);
    for (const action of ACTIONS) {
      const res = await b.post(url, { action, sheet_url: 'https://docs.google.com/spreadsheets/d/1OtherSheet_ProbeOnly_0000000000/edit' });
      assert.equal(res.statusCode, 403, `${name} ${action}: ${res.body}`);
      assert.match(res.json().error, /workspace owner or a workspace admin/, `${name} ${action}`);
      assert.equal(res.json().extra?.sync?.dry_run, undefined, `${name} ${action}: no diff`);
    }
  }
  assert.equal(JSON.stringify(await one('SELECT spreadsheet_id, mapping, enabled, dry_run_at FROM field_sync_settings WHERE project_id=?', [t.projectId])), before, 'nothing changed');
  // Without money.view: bare status only.
  for (const uid of [probes.crew, probes.adminNoMoney]) {
    const res = await browser(uid).get(url);
    assert.equal(res.statusCode, 200, res.body);
    const sy = res.json().extra.sync;
    assert.equal(sy.enabled, true); assert.equal(sy.can_admin, false); assert.equal(sy.can_dry_run, false);
    for (const k of ['url', 'spreadsheet_id', 'last_error', 'holds', 'dry_run_summary', 'last']) assert.equal(sy[k], undefined, `${k} hidden`);
    assert.ok(!res.body.includes(SHEET_ID) && !res.body.includes('14,200'), 'no sheet id or money in the JSON');
    const html = await browser(uid).get(`/field/import?project=${t.projectId}`);
    assert.ok(!html.body.includes(SHEET_ID) && !html.body.includes('14,200'), 'no sheet id or money in the HTML');
    const board = await browser(uid).get(`/field/board?format=json&project=${t.projectId}`);
    assert.match(board.json().extra.sync_alert.message, /the last sync failed; retrying/);
    assert.ok(!board.body.includes('14,200'), 'board banner does not quote the cell');
  }
  // The owner still sees the detail.
  assert.match((await own.get(`/field/board?format=json&project=${t.projectId}`)).json().extra.sync_alert.message, /14,200/);
  // A workspace admin (users.role) passes every gate.
  const wsAdmin = browser(await user('wsadmin@example.com', 'admin'));
  const view = (await wsAdmin.get(url)).json().extra.sync;
  assert.equal(view.can_admin, true); assert.equal(view.can_dry_run, true);
  const dis = await wsAdmin.post(url, { action: 'sync-disable' });
  assert.equal(dis.statusCode, 200, dis.body);
  assert.equal(Number((await one('SELECT enabled FROM field_sync_settings WHERE project_id=?', [t.projectId])).enabled), 0);
  const dry = await wsAdmin.post(url, { action: 'sync-dry-run' });
  assert.equal(dry.statusCode, 200, dry.body);
  assert.ok(dry.json().extra.sync.dry_run.pull, 'the diff shows for owner/admin');
});

test('dry run reads the sheet and writes nothing to RankHub or the sheet', async () => {
  const t = await tenant();
  await sync.saveSettings(t.scope, { sheet_url: SHEET_ID });
  const rep = await sync.dryRun(t.scope);
  assert.deepEqual(rep.pull.created.map(c => c.job_code), ['26-10-Ashgrove', '26-11-Birchwood']);
  assert.equal(rep.pull.lines.costing.created, 1);
  assert.equal(rep.pull.lines.ap.created, 1);
  assert.equal(rep.pull.lines.ar.created, 1);
  assert.deepEqual(rep.headers.master.mapped.includes('GP$'), false, 'formula column not mapped');
  for (const t2 of ['field_jobs', 'field_costs', 'field_ap', 'field_ar', 'field_sync_links', 'field_log', 'crm_contacts']) assert.equal(Number((await one(`SELECT COUNT(*) n FROM ${t2}`)).n), 0, `${t2} untouched`);
  assert.equal(fake.count('batchUpdate'), 0, 'sheet untouched');
});

test('pull: sheet rows become jobs and lines; nothing re-read until the sheet changes; a price edit lands within one tick', async () => {
  const t = await tenant();
  await setUp(t);
  const r1 = await run(t);
  assert.equal(r1.pulled, true);
  const ash = await job('26-10-Ashgrove');
  assert.equal(Number(ash.price_cents), 1420000);
  assert.equal(ash.status, 'Sold');
  assert.equal(ash.updated_by, 'sheet');
  assert.equal(ash.creation_source, 'import'); // RX-w1-15: a job made by the sheet pull is "Imported"
  assert.equal(Number(ash.squares), 28);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_costs WHERE job_id=?', [ash.id])).n), 1);
  assert.equal(Number((await one('SELECT materials_cents FROM field_costs WHERE job_id=?', [ash.id])).materials_cents), 310000);
  const ar = await one('SELECT * FROM field_ar WHERE job_id=?', [ash.id]);
  assert.equal(Number(ar.amount_cents), 1420000); assert.equal(Number(ar.paid_cents), 710000);
  assert.equal((await outbox(t)).length, 0, 'pulled changes never echo back into the outbox');

  // Same Drive version: only the cheap version call, no batchGet (changed-range detection).
  const gets = fake.count('batchGet');
  const r2 = await run(t);
  assert.equal(r2.pulled, false);
  assert.equal(fake.count('batchGet'), gets);

  // Success criterion 3: Marcos edits the price cell on his laptop.
  fake.set('Master List', 2, 'Repair Price', '$15,000.00');
  await run(t);
  assert.equal(Number((await job('26-10-Ashgrove')).price_cents), 1500000);
  assert.ok((await logOf(ash.id)).some(l => l.source === 'sheet' && /Repair Price: \$14,200\.00 → \$15,000\.00/.test(l.said)));
  assert.equal((await outbox(t)).length, 0);

  // Tally appends a new job row: it becomes a job; the numbering moves past it.
  fake.tabs['Master List'].push(['CRR', 'Needs Bid', '10/4/2026', '', '26-40-Cedarly', 'Cy Cedarly', '859-555-0122', 'cy.cedarly@example.com', '40 Fake Ln', 'Repair', '', '', '', 'Flashing', '', '', '']);
  fake.version++;
  await run(t);
  const cy = await job('26-40-Cedarly');
  assert.ok(cy, 'a Tally-appended row becomes a job');
  const next = await field.createJobTx(t.scope, { customer_name: 'Dee Dogwood' });
  assert.match(next.job_code, /^\d\d-41-Dogwood$/, 'new IDs continue after the sheet');

  // A sheet cost line edited in place updates the app line; a new cost row becomes a new line.
  fake.set('Job Costing', 2, 'Actual Materials', '$3,300.00');
  fake.tabs['Job Costing'].push(['26-11-Birchwood', '10/1/2026', '', '$90.00', '', '', 'caulk', '']);
  fake.version++;
  await run(t);
  assert.equal(Number((await one('SELECT materials_cents FROM field_costs WHERE job_id=?', [ash.id])).materials_cents), 330000);
  const bo = await job('26-11-Birchwood');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_costs WHERE job_id=?', [bo.id])).n), 1);
});

test('an unreadable sheet cell is noted once and never replaced by the app fallback, until the app changes the field', async () => {
  const t = await tenant();
  fake.tabs['Master List'][2][1] = 'Waiting on insurance'; // Status
  fake.tabs['Master List'][2][14] = 'TBD'; // Repair Price
  await setUp(t);
  await run(t);
  const bo = await job('26-11-Birchwood');
  assert.equal(bo.status, '', 'mirrored as blank, not guessed');
  assert.equal(bo.price_cents, null);
  assert.equal(bo.date_received ? 'set' : 'blank', 'set', 'a date the sheet has is kept');
  const notes = async () => (await logOf(bo.id)).filter(l => l.kind === 'note').length;
  const n1 = await notes();
  assert.ok(n1 >= 1, 'the unreadable values are noted');
  fake.version++; await run(t);
  fake.version++; await run(t);
  assert.equal(await notes(), n1, 'noted once, not every minute');
  assert.equal(fake.count('batchUpdate'), 0, 'the app never pushes its fallback over the sheet text');
  assert.equal((await outbox(t)).length, 0);
  await field.moveJob(t.scope, { job_id: bo.id, status: 'Sold', expected_status: '' });
  await run(t);
  assert.equal(fake.get('Master List', 3, 'Status'), 'Sold', 'an app change does reach the sheet');
  assert.equal(fake.get('Master List', 3, 'Repair Price'), 'TBD');
});

test('push: a job created in the app is appended; a status move writes only the Status cell; re-running writes nothing', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const made = await field.createJobTx(t.scope, { customer_name: 'Cy Cedarly', customer_phone: '859-555-0122', customer_email: 'cy.cedarly@example.com', address: '40 Fake Ln', price: '2,500', type: 'Repair' });
  const ob = await outbox(t);
  assert.equal(ob.length, 1); assert.equal(ob[0].entity, 'job'); assert.equal(ob[0].state, 'pending');
  const res = await run(t);
  assert.equal(res.push.written, 1);
  const row = fake.rowOf('Master List', made.job_code);
  assert.equal(row, 4, "appended after the last Job ID row (Tally's rule)");
  assert.equal(fake.get('Master List', row, 'Customer Name'), 'Cy Cedarly');
  assert.equal(fake.get('Master List', row, 'Repair Price'), '$2,500.00');
  assert.equal(fake.get('Master List', row, 'Status'), 'Needs Bid');
  assert.equal(fake.get('Master List', row, 'GP$'), '', 'the formula column is never written');
  assert.equal((await outbox(t))[0].state, 'done');
  assert.equal((await outbox(t))[0].pending_key, null);

  // Success criterion 4: drag the card; only the Status cell changes.
  fake.set('Master List', row, 'Crew Assigned', 'Tally wrote this'); // another writer touched another cell of the row
  await run(t); // pull that edit first (the app takes it: only the sheet changed it)
  const updates = fake.count('batchUpdate');
  const now = await job(made.job_code);
  await field.moveJob(t.scope, { job_id: now.id, status: 'Scheduled', expected_status: now.status });
  await run(t);
  assert.equal(fake.count('batchUpdate'), updates + 1);
  assert.equal(fake.get('Master List', row, 'Status'), 'Scheduled');
  assert.equal(fake.get('Master List', row, 'Crew Assigned'), 'Tally wrote this', "the other writer's cell is kept");
  assert.equal((await job(made.job_code)).crew, 'Tally wrote this');

  // Idempotent: nothing pending, nothing written.
  await run(t, { force: true });
  assert.equal(fake.count('batchUpdate'), updates + 1);
  // A crash after the write but before the bookkeeping: the row is found by Job ID and nothing is rewritten.
  await q("UPDATE field_sync_outbox SET state='pending', pending_key=CONCAT(entity, ':', entity_id) WHERE project_id=? ORDER BY id DESC LIMIT 1", [t.projectId]);
  await q("DELETE FROM field_sync_links WHERE project_id=? AND tab='master' AND entity_id=?", [t.projectId, made.id]);
  await run(t, { pull: false });
  assert.equal(fake.count('batchUpdate'), updates + 1, 'no duplicate row, no rewrite');
  assert.equal(fake.tabs['Master List'].filter(r => r[4] === made.job_code).length, 1);
});

test('lines: a cost or payable added in the app is appended; deleting it keeps the row, zeroed and marked VOID', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const ash = await job('26-10-Ashgrove');
  const cost = await field.addCost(t.scope, { job_id: ash.id, materials: '450', materials_text: 'drip edge' });
  const ap = await field.addAp(t.scope, { job_id: ash.id, supplier: 'Other Fake Supply', amount: '120', invoice_no: 'INV-9' });
  await run(t);
  const costRow = fake.tabs['Job Costing'].findIndex(r => r[6] === 'drip edge') + 1;
  assert.equal(costRow, 3);
  assert.equal(fake.get('Job Costing', costRow, 'Actual Materials'), '$450.00');
  assert.equal(fake.get('Job Costing', costRow, 'Job ID'), '26-10-Ashgrove');
  const apRow = fake.rowOf('Accounts Payable', '26-10-Ashgrove') && fake.tabs['Accounts Payable'].findIndex(r => r[0] === 'INV-9') + 1;
  assert.equal(fake.get('Accounts Payable', apRow, 'Supplier'), 'Other Fake Supply');
  // Pulling again does not duplicate the app's own lines.
  fake.version++;
  await run(t);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_costs WHERE job_id=?', [ash.id])).n), 2);
  const rowsBefore = fake.tabs['Job Costing'].length;
  await field.removeLine(t.scope, { line: 'cost', id: cost.id });
  await field.removeLine(t.scope, { line: 'ap', id: ap.id });
  await run(t);
  assert.equal(fake.tabs['Job Costing'].length, rowsBefore, 'no sheet row is deleted');
  assert.equal(fake.get('Job Costing', costRow, 'Actual Materials'), '$0.00');
  assert.match(fake.get('Job Costing', costRow, 'Material List'), /^VOID \(deleted in RankHub \d{4}-\d{2}-\d{2}\) drip edge$/);
  assert.match(fake.get('Accounts Payable', apRow, 'Supplier'), /^VOID/);
  assert.equal(fake.get('Accounts Payable', apRow, 'Amount Owed'), '$0.00');
  // The VOID row is never turned back into a line.
  fake.version++;
  await run(t);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_costs WHERE job_id=?', [ash.id])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_ap WHERE job_id=?', [ash.id])).n), 1);
});

test('a job deleted in the app becomes Status Canceled in the sheet; restoring it puts its status back', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const bo = await job('26-11-Birchwood');
  const ownerScope = { ...t.scope, role: 'owner' };
  await org.trashJob(ownerScope, { job_id: bo.id });
  await run(t);
  const row = fake.rowOf('Master List', '26-11-Birchwood');
  assert.equal(fake.get('Master List', row, 'Status'), 'Canceled');
  assert.equal(fake.tabs['Master List'].length, 3, 'the row stays');
  await org.restoreJob(ownerScope, { job_id: bo.id });
  await run(t);
  assert.equal(fake.get('Master List', row, 'Status'), 'Needs Bid');
  await org.trashJob(ownerScope, { job_id: bo.id });
  await org.purgeJob(ownerScope, { job_id: bo.id });
  await run(t);
  assert.equal(fake.get('Master List', row, 'Status'), 'Canceled');
  fake.version++;
  await run(t);
  assert.equal(await job('26-11-Birchwood'), null, 'a purged job is not re-created from its Canceled row');
});

test('conflict: both sides changed the price; RankHub keeps its value, writes it back and logs the sheet value', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const ash = await job('26-10-Ashgrove');
  await field.updateJob(t.scope, { job_id: ash.id, revision: ash.revision, price: '16,000' });
  fake.set('Master List', 2, 'Repair Price', '$15,500.00'); // Tally / Marcos changed it too, before the drain ran
  await run(t);
  assert.equal(Number((await job('26-10-Ashgrove')).price_cents), 1600000, 'RankHub is the main record');
  assert.equal(fake.get('Master List', 2, 'Repair Price'), '$16,000.00');
  assert.ok((await logOf(ash.id)).some(l => /Sheet sync conflict on Repair Price: the Roofing Books had \$15,500\.00/.test(l.said)));
  // Agreed afterwards: nothing more to write.
  const n = fake.count('batchUpdate');
  await run(t, { force: true });
  assert.equal(fake.count('batchUpdate'), n);
});

test("Tally coexistence: appends wait out Tally's cron minutes; a Job ID held by another customer is never merged", async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  sync.configureSheetSync({ now: () => new Date('2030-10-05T14:16:00Z') }); // Tally's */15 run
  const made = await field.createJobTx(t.scope, { customer_name: 'Cy Cedarly' });
  const res = await run(t);
  assert.equal(res.push.waiting, 1);
  assert.equal(fake.rowOf('Master List', made.job_code), 0, 'not appended during the quiet window');
  assert.equal((await outbox(t))[0].state, 'pending');
  // Updates to existing rows still go through in the quiet window (cell-level, no new row).
  const ash = await job('26-10-Ashgrove');
  await field.updateJob(t.scope, { job_id: ash.id, revision: ash.revision, crew: 'Crew B' });
  await run(t);
  assert.equal(fake.get('Master List', 2, 'Crew Assigned'), 'Crew B');
  sync.configureSheetSync({ now: () => new Date('2030-10-05T14:21:00Z') });
  await run(t);
  assert.ok(fake.rowOf('Master List', made.job_code) > 0, 'appended once the window passed');

  // Tally (or a typo) puts a different customer under a Job ID the app holds: hold + banner, nothing merged.
  const dee = await field.createJobTx(t.scope, { customer_name: 'Dee Dogwood', job_code: '26-50-Dogwood' });
  fake.tabs['Master List'].push(['CRR', 'Needs Bid', '', '', '26-50-Dogwood', 'Someone Else', '', '', '', '', '', '', '', '', '', '', '']);
  fake.version++;
  await run(t);
  const link = await one("SELECT * FROM field_sync_links WHERE project_id=? AND tab='master' AND entity_id=?", [t.projectId, dee.id]);
  assert.equal(link.state, 'collision');
  const alert = await sync.syncAlert(t.scope);
  assert.match(alert.message, /1 Job ID used by different customers/);
  assert.equal(fake.tabs['Master List'].filter(r => r[4] === '26-50-Dogwood').length, 1, 'not appended twice');
  assert.ok(!alert.message.includes('Dee') && !alert.message.includes('Someone'), 'banner carries no names');
});

test('quota backoff: a 429 backs off (Retry-After honoured), the scheduler skips the project, success resets it', async () => {
  const t = await tenant();
  await setUp(t);
  fake.failNext(1, 429, 90);
  const r = await run(t);
  assert.equal(r.retryable, true);
  assert.equal(r.backoff_s, 90);
  let st = await one('SELECT * FROM field_sync_settings WHERE project_id=?', [t.projectId]);
  assert.match(st.last_error, /429/);
  assert.ok(st.next_try_at);
  assert.equal(await sync.ensureSheetSyncJobs(), 0, 'no job while backing off');
  assert.deepEqual(await run(t), { skipped: 'backoff' });
  fake.failNext(1, 503);
  const r2 = await run(t, { force: true });
  assert.equal(r2.backoff_s, 180, 'doubles');
  const r3 = await run(t, { force: true });
  assert.equal(r3.pulled, true);
  st = await one('SELECT * FROM field_sync_settings WHERE project_id=?', [t.projectId]);
  assert.equal(Number(st.backoff_s), 0); assert.equal(st.next_try_at, null); assert.equal(st.last_error, '');
  // A refused write (400) holds the change for the owner instead of retrying forever.
  const ash = await job('26-10-Ashgrove');
  await field.updateJob(t.scope, { job_id: ash.id, revision: ash.revision, crew: 'Crew Z' });
  fake.version++;
  const realHttp = fake.http;
  sync.configureSheetSync({ http: async (url, opts) => (opts?.method === 'POST' ? { ok: false, status: 400, json: async () => ({ error: { message: 'Invalid value at data validation' } }), headers: { get: () => null } } : realHttp(url, opts)) });
  await run(t);
  const held = (await outbox(t)).find(o => o.state === 'hold');
  assert.ok(held, 'held');
  assert.match(held.last_error, /refused/);
  assert.match((await sync.syncAlert(t.scope)).message, /1 change on hold/);
  sync.configureSheetSync({ http: realHttp });
  assert.equal((await sync.retryHeld(t.scope)).requeued, 1);
  await run(t);
  assert.equal(fake.get('Master List', 2, 'Crew Assigned'), 'Crew Z');
});

test('A/R stays read-only in the sheet; app receivables are skipped by the drain', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const ash = await job('26-10-Ashgrove');
  await field.addAr(t.scope, { job_id: ash.id, amount: '100', paid: '0' });
  const before = JSON.stringify(fake.tabs['Accounts Receivable']);
  await run(t);
  assert.equal(JSON.stringify(fake.tabs['Accounts Receivable']), before);
  const ob = (await outbox(t)).find(o => o.entity === 'ar');
  assert.equal(ob.state, 'skipped');
  assert.match(ob.last_error, /read-only/);
});

test('the existing Google connection is used (accessToken), and no customer name, phone or email reaches a log line', async () => {
  const t = await tenant();
  sync.configureSheetSync({ token: undefined });
  await google.saveConnector(t.workspaceId, { refresh_token: 'fake-refresh', access_token: 'stored-access-token', expires_at: Date.now() + 3600000 });
  const seen = [];
  const orig = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const k of Object.keys(orig)) console[k] = (...a) => { seen.push(a.map(String).join(' ')); };
  try {
    await setUp(t);
    await run(t);
    await field.createJobTx(t.scope, { customer_name: 'Cy Cedarly', customer_phone: '859-555-0122', customer_email: 'cy.cedarly@example.com' });
    fake.set('Master List', 3, 'Customer Name', 'Bo Birchwood');
    await run(t);
    fake.failNext(1, 429);
    await run(t, { force: true });
  } finally { Object.assign(console, orig); }
  assert.ok(fake.calls.some(c => c.auth === 'Bearer stored-access-token'), 'Authorization comes from the stored Google connection');
  const text = [...logs, ...seen].join('\n');
  assert.ok(logs.length > 0, 'the sync did log');
  for (const p of PII) assert.ok(!text.includes(p), `log leaked ${p}`);
  for (const v of ['14,200', '14200', '3,100', '3100', '7,100', 'Fake Supply Co', '10 Fake Ln', 'Tear off', '28 sq shingles']) assert.ok(!text.includes(v), `log leaked cell value ${v}`);
  const st = await one('SELECT last_error, last_result FROM field_sync_settings WHERE project_id=?', [t.projectId]);
  for (const p of PII) assert.ok(!`${st.last_error}${st.last_result}`.includes(p), `settings leaked ${p}`);
});

// The CSV importer stored the Books A/P rows before the sync was turned on. Rows with a blank Supplier were saved as
// "Unknown supplier" (a job row) or with the Job ID cell as supplier (a company expense), so the sheet row and the app
// line differ in Supplier only. The pull must adopt those lines, not create a second copy of each.
const csvOf = rows => rows.map(r => r.map(c => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c))).join(',')).join('\n');
test('A/P lines from the CSV import are adopted by the first pull (blank Supplier included), never duplicated', async () => {
  const t = await tenant();
  const master = book().tabs['Master List'];
  const mres = await imp.applySheetImport(t.scope, { tab: 'master', csv: csvOf(master) });
  assert.equal(mres.counts.create, 2);
  const AP = [AP_H,
    ['INV-1', '26-10-Ashgrove', 'Fake Supply Co', '9/6/2026', '$3,100.00'], // plain row
    ['', '26-10-Ashgrove', '', '9/7/2026', '$450.00'], // blank Supplier -> "Unknown supplier"
    ['', '26-10-Ashgrove', '', '9/7/2026', '$450.00'], // the same blank row twice: two lines, two adoptions
    ['CK 1042', '26-11-Birchwood', '', '9/8/2026', '$1,234.50'], // blank Supplier with a check number
    ['', '26-11-Birchwood', 'Fake Gutter LLC', '', '$80.00'], // no Invoice Date
    ['', 'Fake Dumpster Rental', '', '9/9/2026', '$300.00'], // no job: company expense, supplier = Job ID cell
    ['', '', '', '9/9/2026', '$25.00'], // no job, no supplier: company expense, "Unknown supplier"
  ];
  const ares = await imp.applySheetImport(t.scope, { tab: 'ap', csv: csvOf(AP) });
  assert.equal(ares.counts.create, 5);
  assert.equal(ares.counts.company_expense, 2);
  const imported = await q("SELECT * FROM field_ap WHERE project_id=? AND source='import' ORDER BY id", [t.projectId]);
  assert.deepEqual(imported.map(r => r.supplier), ['Fake Supply Co', 'Unknown supplier', 'Unknown supplier', 'Unknown supplier', 'Fake Gutter LLC'], 'the importer substituted the blank suppliers');
  fake.tabs['Accounts Payable'] = AP.map(r => [...r]);
  await sync.saveSettings(t.scope, { sheet_url: SHEET_ID });
  const dry = await sync.dryRun(t.scope);
  assert.deepEqual(dry.pull.lines.ap, { created: 0, updated: 0, adopted: 5, gone: 0, no_job: 2, rejected: 0 }, 'every imported line is adopted; company-expense rows stay no_job');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_sync_links WHERE project_id=?', [t.projectId])).n), 0, 'dry run writes nothing');

  await sync.enableSync(t.scope, {});
  const r1 = await run(t);
  assert.equal(r1.pull.lines.ap.adopted, 5);
  assert.equal(r1.pull.lines.ap.created, 0);
  const lines = await q('SELECT * FROM field_ap WHERE project_id=? ORDER BY id', [t.projectId]);
  assert.equal(lines.length, 5, 'no duplicate A/P line');
  const links = await q("SELECT * FROM field_sync_links WHERE project_id=? AND tab='ap' ORDER BY row_hint", [t.projectId]);
  assert.deepEqual(links.map(l => [Number(l.entity_id), l.row_hint]), lines.map((r, i) => [Number(r.id), i + 2]), 'each sheet row adopts its own line, first unused first');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_company_expenses WHERE project_id=?', [t.projectId])).n), 2);
  const sheetBefore = JSON.stringify(fake.tabs['Accounts Payable']);
  await run(t, { force: true });
  assert.equal(JSON.stringify(fake.tabs['Accounts Payable']), sheetBefore, 'adopted lines are not appended back to the sheet');
  assert.equal((await q('SELECT id FROM field_ap WHERE project_id=?', [t.projectId])).length, 5, 'a second pull changes nothing');

  // A genuinely new sheet row still creates. A row on another job with the same values as an Ashgrove line is a new
  // line for that job (lines are never adopted across jobs).
  fake.tabs['Accounts Payable'].push(['', '26-10-Ashgrove', 'Fake Lumber', '10/1/2026', '$75.00']);
  fake.tabs['Accounts Payable'].push(['', '26-11-Birchwood', '', '9/7/2026', '$450.00']);
  fake.version++;
  const r2 = await run(t, { force: true });
  assert.equal(r2.pull.lines.ap.created, 2);
  assert.equal(r2.pull.lines.ap.adopted, 0);
  const bo = await job('26-11-Birchwood');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_ap WHERE job_id=?', [bo.id])).n), 3);
});

test('adoptCanon: only an import line with the importer substitute matches a blank sheet Supplier', () => {
  const rec = { raw: { job_code: '26-10-Ashgrove', supplier: '' }, cmp: { invoice_no: '', supplier: '', invoice_date: '2026-09-07', amount: '45000' } };
  const line = (o = {}) => ({ invoice_no: '', supplier: 'Unknown supplier', invoice_date: '2026-09-07', amount_cents: 45000, source: 'import', ...o });
  assert.equal(sync.adoptCanon('ap', line(), rec).supplier, '');
  assert.equal(sync.adoptCanon('ap', line({ supplier: '26-10-Ashgrove' }), rec).supplier, '', 'Job ID cell used as supplier');
  assert.equal(sync.adoptCanon('ap', line({ source: 'app' }), rec).supplier, 'Unknown supplier', 'an app-typed line is never treated as a substitute');
  assert.equal(sync.adoptCanon('ap', line({ supplier: 'Fake Supply Co' }), rec).supplier, 'Fake Supply Co', 'a real supplier never matches a blank cell');
  assert.equal(sync.adoptCanon('ap', line(), { ...rec, cmp: { ...rec.cmp, supplier: 'Fake Supply Co' } }).supplier, 'Unknown supplier', 'a filled sheet Supplier must match exactly');
});

// ---- sheet-dropdowns (migration 146): the sheet's dropdowns mirrored into the forms, the store and the push ----
test("dropdowns: the dry run and every pull read the sheet's rules; the job forms get them, Type follows the sheet", async () => {
  const t = await tenant();
  await sync.saveSettings(t.scope, { sheet_url: SHEET_ID });
  assert.equal((await one('SELECT lists FROM field_sync_settings WHERE project_id=?', [t.projectId])).lists, null, 'nothing read until the sheet is');
  await sync.dryRun(t.scope);
  const st = await one('SELECT lists, lists_at FROM field_sync_settings WHERE project_id=?', [t.projectId]);
  const lists = JSON.parse(st.lists);
  assert.deepEqual(lists.master.company, { values: ['CRR', 'Acme Roofing', 'Acme Property Services'], strict: true });
  assert.deepEqual(lists.master.type, { values: ['Repair', 'Warranty', 'Reroof'], strict: true });
  assert.deepEqual(lists.master.lead_source, { values: ['Referral', 'Yelp'], strict: false }, 'a Settings-range rule is resolved to its values, blanks dropped');
  assert.deepEqual(lists.master.sales_rep, { values: ['Workspace Owner', 'Jose Valle', 'Thomas White'], strict: false });
  assert.equal(lists.master.crew, undefined, 'no rule on Crew Assigned: free text stays free text');
  assert.deepEqual(lists.ap.supplier, { values: ['Fake Supply Co', 'ABC Supply'], strict: false });
  assert.ok(st.lists_at);
  const status = await sync.syncStatus(t.scope);
  assert.equal(status.dropdowns.length, 6);
  assert.deepEqual(status.dropdowns.find(d => d.field === 'type'), { tab: 'master', field: 'type', label: 'Type', tab_name: 'Master List', values: ['Repair', 'Warranty', 'Reroof'], strict: true });
  assert.deepEqual(status.off_list, [], 'nothing typed outside a strict list yet');

  // The rules change in the sheet (a value added to the Type dropdown): the next pull picks it up.
  await sync.enableSync(t.scope, {});
  await run(t);
  fake.rules['Master List'].Type.values.push('Paint'); fake.version++;
  await run(t);
  assert.deepEqual(JSON.parse((await one('SELECT lists FROM field_sync_settings WHERE project_id=?', [t.projectId])).lists).master.type.values, ['Repair', 'Warranty', 'Reroof', 'Paint']);
  const reads = fake.calls.filter(c => c.kind === 'meta').length;
  await run(t);
  assert.equal(fake.calls.filter(c => c.kind === 'meta').length, reads, 'the sheet did not change: no rules read');

  // The forms: a strict rule is a pick list, a warning-only rule suggests, Type lists exactly the sheet's values.
  const browser = createBrowser(app, { cookie: `rh_session=${signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const ash = await job('26-10-Ashgrove');
  const vm = (await browser.get(`/field/job?format=json&project=${t.projectId}&job=${ash.id}`)).json();
  assert.deepEqual(vm.extra.types, ['Repair', 'Warranty', 'Reroof', 'Paint', 'Concierge'], 'Type offers the sheet list, not the app constant (plus the app-written Concierge Type, Concierge Plan A)');
  assert.equal(vm.extra.sheet_lists.company.strict, true);
  assert.deepEqual(vm.extra.sheet_lists.supplier.values, ['Fake Supply Co', 'ABC Supply']);
  const html = (await browser.get(`/field/job?project=${t.projectId}&job=${ash.id}`)).body;
  assert.match(html, /<select name="company"[^>]*>[\s\S]*?<option selected>CRR<\/option>/, 'Company is a pick list with the job value selected');
  assert.match(html, /<input name="lead_source"[^>]*list="sheet-dd-lead_source"/, 'Lead Source stays typable with suggestions');
  assert.match(html, /<datalist id="sheet-dd-lead_source"><option value="Referral"><option value="Yelp"><\/datalist>/);
  assert.match(html, /<input name="crew" value="Crew A" maxlength="120">/, 'no rule: the plain input');
  assert.doesNotMatch(html, /<option>Doors<\/option>/, 'an app-only type is not offered');
  const board = (await browser.get(`/field/board?project=${t.projectId}`)).body;
  assert.match(board, /<label>Company<select name="company">/, 'the new-job form shows the Company list');
  assert.match(board, /<label>Sales Rep<input name="sales_rep"[^>]*list="sheet-dd-sales_rep"/);
  const ap = (await browser.get(`/field/job?project=${t.projectId}&job=${ash.id}&tab=ap`)).body;
  assert.match(ap, /<input name="supplier" value="" maxlength="120" list="sheet-dd-supplier" required>/, 'Supplier suggests the A/P list and stays required');
});

test('dropdowns: the store refuses an app value a strict list rejects, keeps the list spelling; sheet values always pull', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  await assert.rejects(field.createJobTx(t.scope, { customer_name: 'Cy Cedarly', company: 'Vivid Auto Colors' }), /Company must be one of the Roofing Books dropdown: CRR, Acme Roofing, Acme Property Services/);
  await assert.rejects(field.createJobTx(t.scope, { customer_name: 'Cy Cedarly', type: 'Doors' }), /Type must be one of: Repair, Warranty, Reroof/, 'Type follows the sheet list when it is strict');
  const made = await field.createJobTx(t.scope, { customer_name: 'Cy Cedarly', company: 'Acme Property Services', type: 'warranty', lead_source: 'Door Knocking', sales_rep: 'yelp' });
  assert.equal(made.company, 'Acme Property Services', 'the list spelling wins');
  assert.equal(made.type, 'Warranty', 'a sheet-only type is valid in the app');
  assert.equal(made.lead_source, 'Door Knocking', 'a warning-only list allows any value');
  assert.equal(made.sales_rep, 'yelp', 'a value outside a warning-only list is kept as typed');
  await assert.rejects(field.updateJob(t.scope, { job_id: made.id, revision: made.revision, company: 'Nope' }), /Company must be one of/);
  const ash = await job('26-10-Ashgrove');
  const paid = await field.addAp(t.scope, { job_id: ash.id, supplier: 'abc supply', amount: '10' });
  assert.equal((await one('SELECT supplier FROM field_ap WHERE id=?', [paid.id])).supplier, 'ABC Supply');
  await field.addAp(t.scope, { job_id: ash.id, supplier: 'Somebody Else', amount: '10' }); // warning-only: allowed
  // The sheet is never refused: a Warranty row pulls in with its type, a Company outside the list is read as is.
  fake.tabs['Master List'].push(['Vivid Auto Colors', 'Sold', '9/3/2026', '', '26-12-Cedar', 'Cy Cedarly', '', '', '12 Fake Ln', 'Warranty', 'Referral', 'Workspace Owner', '', 'Flashing', '$300.00', '', '']);
  fake.version++;
  const res = await run(t);
  assert.equal(res.pull.created, 1);
  const cedar = await job('26-12-Cedar');
  assert.equal(cedar.type, 'Warranty'); assert.equal(cedar.company, 'Vivid Auto Colors');
  assert.equal((await logOf(cedar.id)).filter(l => /cannot use/.test(String(l.said ?? l.text ?? l.body ?? ''))).length, 0, 'no "cannot use" note: Warranty is readable');
});

test('dropdowns: a value a strict sheet dropdown rejects is held, never written; the panel counts it; fixing it releases it', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const { tx } = await import('../src/crm/store.js');
  const { queueSync } = await import('../src/field/sync-outbox.js');
  const ash = await job('26-10-Ashgrove');
  // A value that reached the column before the lists were mirrored (or through a path without the gate).
  await q("UPDATE field_jobs SET company='Vivid Auto Colors', revision=revision+1 WHERE id=?", [ash.id]);
  await tx(db => queueSync(db, t.scope, 'job', ash.id, { source: 'app' }));
  const updates = fake.count('batchUpdate');
  const res = await run(t);
  assert.equal(res.push.held, 1); assert.equal(res.push.written, 0);
  assert.equal(fake.count('batchUpdate'), updates, 'nothing was typed into the sheet');
  assert.equal(fake.get('Master List', 2, 'Company'), 'CRR');
  const ob = (await outbox(t)).find(o => o.entity === 'job' && Number(o.entity_id) === Number(ash.id));
  assert.equal(ob.state, 'hold');
  assert.match(ob.last_error, /Company "Vivid Auto Colors" is not in the Roofing Books dropdown \(CRR, Acme Roofing, Acme Property Services\); fix it in RankHub/);
  const status = await sync.syncStatus(t.scope);
  assert.deepEqual(status.off_list, [{ tab: 'master', field: 'company', label: 'Company', count: 1, values: ['Vivid Auto Colors'] }]);
  assert.ok((await sync.syncAlert(sys(t))).message.includes('1 change on hold'));
  // Fixed in RankHub: the retry writes the new value.
  const now = await job('26-10-Ashgrove');
  await field.updateJob(t.scope, { job_id: now.id, revision: now.revision, company: 'Acme Roofing' });
  await sync.retryHeld(t.scope);
  const res2 = await run(t);
  assert.equal(res2.push.written, 1);
  assert.equal(fake.get('Master List', 2, 'Company'), 'Acme Roofing');
  assert.deepEqual((await sync.syncStatus(t.scope)).off_list, []);
  // A new line whose Supplier is outside a warning-only list is written (the sheet only warns there).
  await field.addAp(t.scope, { job_id: now.id, supplier: 'Somebody Else', amount: '10' });
  const res3 = await run(t);
  assert.equal(res3.push.written, 1, `written: ${JSON.stringify(res3.push)}`);
});

test('dropdowns: review fixes — a case-different value stays selected, an unchanged off-list value never locks the job, custom statuses still write', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const browser = createBrowser(app, { cookie: `rh_session=${signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const ash = await job('26-10-Ashgrove');
  // Imported before the lists existed, in another case: the pick list still selects it (no silent blank on save).
  await q("UPDATE field_jobs SET company='crr', revision=revision+1 WHERE id=?", [ash.id]);
  let html = (await browser.get(`/field/job?project=${t.projectId}&job=${ash.id}`)).body;
  assert.match(html, /<option selected>CRR<\/option>/);
  assert.doesNotMatch(html, /data-off-list/, 'a case-different value is not off the list');
  // A value a strict list rejects, posted back unchanged with another edit: the edit goes through, the value stays.
  await q("UPDATE field_jobs SET company='Vivid Auto Colors', revision=revision+1 WHERE id=?", [ash.id]);
  let now = await job('26-10-Ashgrove');
  const saved = await field.updateJob(t.scope, { job_id: now.id, revision: now.revision, company: 'Vivid Auto Colors', squares: '31' });
  assert.equal(Number(saved.squares), 31); assert.equal(saved.company, 'Vivid Auto Colors');
  html = (await browser.get(`/field/job?project=${t.projectId}&job=${ash.id}`)).body;
  assert.match(html, /<option selected>Vivid Auto Colors<\/option><\/select> <small class="muted" data-off-list>/);
  now = await job('26-10-Ashgrove');
  await assert.rejects(field.updateJob(t.scope, { job_id: now.id, revision: now.revision, company: 'Another Off List' }), /Company must be one of/, 'changing it to another off-list value is refused');
  // Status is the app's workflow: a custom status is written (the sheet flags that one cell), never held.
  await q("UPDATE field_jobs SET company='CRR', revision=revision+1 WHERE id=?", [ash.id]);
  await field.listStatuses(t.scope); // seeds the Default workflow
  const boards = await import('../src/field/boards.js');
  const wf = (await boards.listWorkflows(t.scope))[0];
  await boards.addStatus(t.scope, { workflow_id: wf.id, label: 'Waiting on parts', kind: 'won', journey_step: 'scheduled' });
  now = await job('26-10-Ashgrove');
  await field.moveJob(t.scope, { job_id: now.id, status: 'Waiting on parts', expected_status: now.status });
  const res = await run(t);
  assert.equal(res.push.held, 0, JSON.stringify(res.push));
  assert.equal(fake.get('Master List', 2, 'Status'), 'Waiting on parts');
  assert.equal(fake.get('Master List', 2, 'Company'), 'CRR');
});

test('Repair Price wins over a picked bid on both sides of the sheet sync', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const ash = await job('26-10-Ashgrove');
  const bid = await field.addBid(t.scope, { job_id: ash.id, label: 'Option A', amount: '20000' });
  await field.pickBid(t.scope, { bid_id: bid.id });
  let rec = await field.readJob(t.scope, ash.id);
  assert.equal(rec.totals.money.price_source, 'bid');
  assert.equal(rec.totals.money.price_cents, 2000000);

  // App -> sheet: the picked amount is the Repair Price cell.
  await run(t);
  const row = fake.rowOf('Master List', '26-10-Ashgrove');
  assert.equal(fake.get('Master List', row, 'Repair Price'), '$20,000.00');

  // A typed Repair Price replaces the pick and the sheet cell follows.
  const cur = await job('26-10-Ashgrove');
  await field.updateJob(t.scope, { job_id: cur.id, revision: cur.revision, price: '17500' });
  rec = await field.readJob(t.scope, ash.id);
  assert.equal(rec.totals.money.price_source, 'job');
  assert.equal(rec.totals.money.price_cents, 1750000);
  assert.ok(rec.bids.every(b => Number(b.picked) === 0));
  await run(t);
  assert.equal(fake.get('Master List', row, 'Repair Price'), '$17,500.00');

  // Sheet -> app: pick again, let that price land, then edit the cell. The job's price follows the cell.
  const again = await field.addBid(t.scope, { job_id: ash.id, label: 'Option B', amount: '19000' });
  await field.pickBid(t.scope, { bid_id: again.id });
  await run(t);
  assert.equal(fake.get('Master List', row, 'Repair Price'), '$19,000.00');
  fake.set('Master List', row, 'Repair Price', '$15,500.00');
  await run(t);
  rec = await field.readJob(t.scope, ash.id);
  assert.equal(Number(rec.job.price_cents), 1550000);
  assert.equal(rec.totals.money.price_source, 'job');
  assert.equal(rec.totals.money.price_cents, 1550000);
  assert.ok(rec.bids.every(b => Number(b.picked) === 0));
  assert.ok(rec.log.some(l => l.source === 'sheet' && /Repair Price: \$19,000\.00 → \$15,500\.00/.test(l.said) && /Option B/.test(l.said) && /no longer the price/.test(l.said)));
});

test('picking a customer pushes the name, phone and email, and a sheet name does not reassign the contact', async () => {
  const t = await tenant();
  await setUp(t);
  await run(t);
  const ash = await job('26-10-Ashgrove');
  await field.updateJob(t.scope, { job_id: ash.id, revision: ash.revision, customer_name: 'Ned Newname', customer_phone: '5550109', customer_email: 'ned@example.com' });
  logs.length = 0;
  await run(t);
  const row = fake.rowOf('Master List', '26-10-Ashgrove');
  assert.equal(fake.get('Master List', row, 'Customer Name'), 'Ned Newname');
  assert.equal(fake.get('Master List', row, 'Phone a'), '5550109');
  assert.equal(fake.get('Master List', row, 'Email'), 'ned@example.com');
  const text = logs.join('\n');
  assert.ok(!text.includes('Ned Newname') && !text.includes('ned@example.com') && !text.includes('5550109'), 'the sync log does not carry the customer');
  const id = (await job('26-10-Ashgrove')).contact_id;
  fake.set('Master List', row, 'Customer Name', 'Someone Else');
  await run(t);
  const kept = await job('26-10-Ashgrove');
  assert.equal(kept.contact_id, id, 'a sheet name does not reassign the CRM contact');
  assert.equal((await one('SELECT name FROM crm_contacts WHERE id=?', [id])).name, 'Ned Newname');
  assert.equal(fake.get('Master List', row, 'Customer Name'), 'Someone Else', 'a sheet-only name edit is not a contact change, so the pull leaves the cell');
});
