// test/r11-jobs.ap-paid.test.js — r11 track A (jobs), BUG-025: a bill on a job (A/P) can be marked paid (and unpaid)
// with money.edit; migration 121 adds paid_at / paid_cents. The Roofing Books sheet sync ignores the new columns: a
// dry run after marking paid shows exactly what it showed before, and a sync run writes nothing to the sheet.
// The sheet is a FAKE Google layer (never the real sheet). Fixture names and numbers are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const sync = await import('../src/field/sheet-sync.js');
const team = await import('../src/field/team.js');

const SHEET_ID = '1FakeRoofingBooksSheetId_ForTestsOnly_000';
const MASTER_H = ['Company', 'Status', 'Date Recieved', 'Date Completed', 'Job ID', 'Customer Name', 'Phone a', 'Email', 'Address', 'Type', 'Lead Source', 'Sales Rep', '(Squares)', 'Repair Description', 'Repair Price', 'GP$', 'Crew Assigned'];
const COST_H = ['Job ID', 'Date', 'Actual Revenue', 'Actual Materials', 'Sub Labor', 'Employee Labor', 'Material List', 'GM%'];
const AP_H = ['Invoice or Check #', 'Job ID', 'Supplier', 'Invoice Date', 'Amount Owed'];
const AR_H = ['Job ID', 'Date', 'Status', 'Total Contract Price', 'First Payment', 'Deductible', 'Final Payment', 'Balance Due'];

// A minimal fake Google (as test/field.sheet-sync.test.js): tabs as 2-D arrays, a version bump per write.
class FakeGoogle {
  constructor(tabs) { this.tabs = tabs; this.version = 1; this.calls = []; }
  count(kind) { return this.calls.filter(c => c.kind === kind).length; }
  http = async (url, opts = {}) => {
    const u = new URL(url);
    const kind = u.hostname.includes('www.googleapis.com') ? 'version' : u.pathname.endsWith(':batchGet') ? 'batchGet' : u.pathname.endsWith(':batchUpdate') ? 'batchUpdate' : 'meta';
    this.calls.push({ kind });
    const res = (status, body) => ({ ok: status < 400, status, json: async () => body, headers: { get: () => null } });
    if (kind === 'version') return res(200, { version: String(this.version), modifiedTime: new Date().toISOString() });
    if (kind === 'meta') return res(200, { properties: { title: 'Fake Roofing Books' }, sheets: Object.keys(this.tabs).map(t => ({ properties: { title: t } })) });
    if (kind === 'batchGet') {
      const ranges = u.searchParams.getAll('ranges');
      return res(200, { valueRanges: ranges.map(r => ({ range: r, values: (this.tabs[r.replace(/^'|'$/g, '').replace(/''/g, "'")] || []).map(row => row.map(c => (c == null ? '' : String(c)))) })) });
    }
    this.version++;
    return res(200, { totalUpdatedCells: JSON.parse(opts.body).data.length });
  };
}
const book = () => new FakeGoogle({
  'Master List': [MASTER_H, ['CRR', 'Sold', '9/1/2026', '', '26-10-Ashgrove', 'Ann Ashgrove', '859-555-0110', '', '10 Fake Ln', 'Reroof', 'Referral', 'Workspace Owner', '28', 'Tear off', '$14,200.00', '', 'Crew A']],
  'Job Costing': [COST_H, ['26-10-Ashgrove', '9/5/2026', '', '$3,100.00', '$2,000.00', '', '28 sq shingles', '']],
  'Accounts Payable': [AP_H, ['INV-1', '26-10-Ashgrove', 'Fake Supply Co', '9/6/2026', '$3,100.00']],
  'Accounts Receivable': [AR_H, ['26-10-Ashgrove', '9/20/2026', 'Partial', '$14,200.00', '$7,100.00', '', '', '$7,100.00']],
});

let app; let fake;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables();
  fake = book();
  sync.configureSheetSync({ http: fake.http, token: async () => 'fake-token', inline: false, now: () => new Date('2030-10-05T14:07:00Z') });
});

async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS ap' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CRR', 'ap.example']);
  const projectId = p.insertId;
  const mk = uid => {
    const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
    const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
    return { b, read: async (tool, extra = '') => (await b.get(url(tool, extra))).json(), act: (tool, payload) => b.post(url(tool), payload) };
  };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, mk, ...mk(userId) };
}
// Dry-run reports without fields that change per run.
const stable = rep => JSON.parse(JSON.stringify(rep, (k, v) => (/_at$|^at$|fetched/.test(k) ? undefined : v)));

test('BUG-025: mark an A/P bill paid (and unpaid) on the Job page; money.edit only; the Job Log keeps it', async () => {
  const t = await tenant();
  const created = await t.act('board', { action: 'create', customer_name: 'Pax Payer', address: '1 Fake St' });
  const job = created.json().result;
  const ap = await field.addAp(t.scope, { job_id: job.id, supplier: 'Fake Supply Co', amount: '1200', invoice_no: 'INV-7' });
  const r = await t.act('job', { action: 'mark-paid', id: ap.id, paid_at: '2026-10-02' });
  assert.equal(r.statusCode, 200, r.body);
  let row = await one('SELECT paid_at, paid_cents FROM field_ap WHERE id=?', [ap.id]);
  assert.equal(field.fmtDate(row.paid_at), '2026-10-02');
  assert.equal(Number(row.paid_cents), 120000, 'defaults to the full amount owed');
  const log = await one("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'A/P: Fake Supply Co paid%'", [job.id]);
  assert.match(log.said, /paid \$1,200\.00 on 2026-10-02/);
  const page = await t.read('job', `&job=${job.id}&tab=ap`);
  assert.equal(Number(page.extra.record.ap[0].paid_cents), 120000);
  const html = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=ap`);
  assert.match(html.body, /data-ap-paid="1"/);
  // A partial payment and an unpay.
  await t.act('job', { action: 'mark-paid', id: ap.id, paid: '500' });
  assert.equal(Number((await one('SELECT paid_cents FROM field_ap WHERE id=?', [ap.id])).paid_cents), 50000);
  assert.equal((await t.act('job', { action: 'mark-unpaid', id: ap.id })).statusCode, 200);
  row = await one('SELECT paid_at, paid_cents FROM field_ap WHERE id=?', [ap.id]);
  assert.equal(row.paid_at, null); assert.equal(row.paid_cents, null);
  // A role without money.edit is refused.
  await team.seedDefaultRoles(t.scope);
  const lead = (await team.listRoles(t.scope)).find(x => x.name === 'Crew lead');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'lead@example.com', hashPassword('longenough123'), 'Lee Lead', 'member']);
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: lead.id });
  const refused = await t.mk(u.insertId).act('job', { action: 'mark-paid', id: ap.id });
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal((await one('SELECT paid_at FROM field_ap WHERE id=?', [ap.id])).paid_at, null);
});

test('BUG-025: the sheet sync ignores paid_at / paid_cents: the dry run is unchanged and a sync run writes nothing', async () => {
  const t = await tenant();
  await sync.saveSettings(t.scope, { sheet_url: `https://docs.google.com/spreadsheets/d/${SHEET_ID}/edit` });
  await sync.dryRun(t.scope);
  await sync.enableSync(t.scope, {});
  await sync.syncProject({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, { log: () => {} });
  const apRow = await one('SELECT * FROM field_ap WHERE project_id=?', [t.projectId]);
  assert.ok(apRow, 'the pull adopted the sheet payable');
  fake.version++;
  const before = stable(await sync.dryRun(t.scope));
  const outboxBefore = Number((await one('SELECT COUNT(*) AS n FROM field_sync_outbox WHERE project_id=?', [t.projectId])).n);
  const writesBefore = fake.count('batchUpdate');
  await field.markApPaid(t.scope, { id: apRow.id, paid_at: '2026-10-03' });
  fake.version++;
  const afterRep = stable(await sync.dryRun(t.scope));
  assert.deepEqual(afterRep, before, 'the dry run shows no diff for a paid bill');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_sync_outbox WHERE project_id=?', [t.projectId])).n), outboxBefore, 'nothing queued for the sheet');
  await sync.syncProject({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, { log: () => {} });
  assert.equal(fake.count('batchUpdate'), writesBefore, 'no cell written');
  // And a later pull keeps the paid state.
  fake.version++;
  await sync.syncProject({ workspaceId: t.workspaceId, projectId: t.projectId, userId: null }, { log: () => {} });
  assert.equal(Number((await one('SELECT paid_cents FROM field_ap WHERE id=?', [apRow.id])).paid_cents), 310000);
});
