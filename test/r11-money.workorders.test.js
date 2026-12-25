// r11 money track (2026-10-05): BUG-043 + BQ-03. Work orders, crews, crew members and the subcontractor home
// (/field/work-orders), and scheduled work orders on the Dispatch Calendar week view. Visibility: owner sees all; a
// login on a crew as a subcontractor sees only its own crews' work orders; an assigned-only Crew role sees only the
// work orders of its jobs or crews. No money on these pages. Every name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const cal = await import('../src/field/calendar.js');
const wo = await import('../src/field/work-orders.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  return {
    userId, b, scope: { workspaceId, projectId, userId },
    get: (tool, extra) => b.get(url(tool, extra)),
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (tool, payload) => b.post(url(tool), payload),
    must: async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body}`); return r.json().result; },
  };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS crews' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crews.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function login(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
const tomorrow = () => cal.addDays(field.businessDay().date, 1);

async function setup(t) {
  const job1 = await field.createJobTx(t.scope, { customer_name: 'Jo Juniper', address: '1 Fake Rd, Testville KY' });
  const job2 = await field.createJobTx(t.scope, { customer_name: 'Kit Kale', address: '2 Fake Rd, Testville KY' });
  const sub = await login(t, 'sub@example.com', ['jobs.view', 'documents.view']);
  const crew = await login(t, 'crew@example.com', ['jobs.view', 'time.edit', 'documents.view', 'jobs.assigned_only']);
  await team.assign(t.scope, { job_id: job1.id, user_id: crew.userId });
  const a = await t.must('work-orders', { action: 'create-crew', name: 'Crew A' });
  const b = await t.must('work-orders', { action: 'create-crew', name: 'Crew B' });
  await t.must('work-orders', { action: 'add-member', crew_id: String(a.id), user_id: String(sub.userId), company: 'Fake Gutters LLC', kind: 'sub' });
  await t.must('work-orders', { action: 'add-member', crew_id: String(b.id), name: 'Outside Ollie', company: 'Fake Siding Co', kind: 'sub' });
  const day = tomorrow();
  const wo1 = await t.must('work-orders', { action: 'create-wo', job_id: String(job1.id), crew_id: String(a.id), title: 'Gutters, budget $500', scheduled_start: `${day}T08:00`, scheduled_end: `${day}T12:00`, instructions: 'Back side first', status: 'dispatched' });
  const wo2 = await t.must('work-orders', { action: 'create-wo', job_id: String(job2.id), crew_id: String(b.id), title: 'Siding repair', scheduled_start: `${day}T09:00` });
  const wo3 = await t.must('work-orders', { action: 'create-wo', job_id: String(job1.id), crew_id: String(b.id), title: 'Fascia', scheduled_start: `${day}T13:00` });
  return { job1, job2, sub, crew, a, b, wo1, wo2, wo3, day };
}
const ids = (vm) => vm.extra.rows.map(r => r.id).sort((x, y) => x - y);

test('BUG-043: owner sees every work order; a sub sees only its own crew; an assigned-only crew sees only its jobs', async () => {
  const t = await tenant();
  const f = await setup(t);
  assert.deepEqual(ids(await t.read('work-orders', '&mine=0')), [f.wo1.id, f.wo2.id, f.wo3.id]);

  const subHome = await f.sub.read('work-orders');
  assert.equal(subHome.extra.home, true, 'a sub lands on My work orders');
  assert.equal(subHome.extra.sub, true);
  assert.deepEqual(ids(subHome), [f.wo1.id], 'only the work orders of its own crew');
  assert.deepEqual(ids(await f.sub.read('work-orders', '&mine=0')), [f.wo1.id], 'mine=0 does not widen it');
  assert.equal((await f.sub.get('work-orders', `&wo=${f.wo3.id}`)).statusCode, 404, 'another crew on the same job is a 404');
  assert.equal((await f.sub.get('work-orders', `&wo=${f.wo2.id}`)).statusCode, 404);
  const subCsv = await f.sub.b.get(`/field/work-orders?project=${t.projectId}&format=csv&table=0`);
  assert.equal(subCsv.statusCode, 200);
  assert.doesNotMatch(subCsv.body, /Siding repair|Fascia/);

  const crewList = await f.crew.read('work-orders', '&mine=0');
  assert.deepEqual(ids(crewList), [f.wo1.id, f.wo3.id], 'work orders on its assigned job only');
  assert.equal((await f.crew.get('work-orders', `&wo=${f.wo2.id}`)).statusCode, 404);
  assert.deepEqual(ids(await f.crew.read('work-orders', '&mine=1')), [], 'it is on no crew');

  const detail = await f.sub.read('work-orders', `&wo=${f.wo1.id}`);
  assert.equal(detail.extra.wo.title, 'Gutters, budget $***', 'amounts are masked for a role without money.view');
  assert.ok(!JSON.stringify(detail).includes('$500'));
  const ownerView = await t.read('work-orders', `&wo=${f.wo1.id}`);
  assert.equal(ownerView.extra.wo.title, 'Gutters, budget $500');
  assert.equal(ownerView.extra.wo.start_local, `${f.day}T08:00`, 'stored UTC, shown as Eastern wall time');
});

test('BUG-043: scheduled work orders show on the Dispatch Calendar week view with the same visibility', async () => {
  const t = await tenant();
  const f = await setup(t);
  const all = await t.read('dispatch');
  const owner = all.extra.events.filter(e => e.extendedProps.kind === 'dispatch').map(e => e.extendedProps.record_id).sort((x, y) => x - y);
  assert.deepEqual(owner, [f.wo1.id, f.wo2.id, f.wo3.id]);
  assert.equal(all.kpis.find(k => k.label === 'Crew dispatch').value, 3);
  assert.notEqual(all.kpis.find(k => k.label === 'Crew dispatch').sub, 'work orders not installed yet');
  const sub = await f.sub.read('dispatch');
  assert.deepEqual(sub.extra.events.filter(e => e.extendedProps.kind === 'dispatch').map(e => e.extendedProps.record_id), [f.wo1.id]);
  assert.ok(!JSON.stringify(sub.extra.events).includes('Siding repair'));
  const crew = await f.crew.read('dispatch');
  assert.deepEqual(crew.extra.events.filter(e => e.extendedProps.kind === 'dispatch').map(e => e.extendedProps.record_id).sort((x, y) => x - y), [f.wo1.id, f.wo3.id]);
  const onlyDispatch = await t.read('dispatch', '&kind=appointment');
  assert.equal(onlyDispatch.extra.events.filter(e => e.extendedProps.kind === 'dispatch').length, 0, 'the kind filter still applies');
});

test('BUG-043: the sub accepts, starts and finishes its own work order; it cannot create, edit or touch another crew', async () => {
  const t = await tenant();
  const f = await setup(t);
  const no = await f.sub.act('work-orders', { action: 'create-wo', job_id: String(f.job1.id), title: 'Mine' });
  assert.equal(no.statusCode, 403);
  const edit = await f.sub.act('work-orders', { action: 'update-wo', work_order_id: String(f.wo1.id), title: 'Changed' });
  assert.equal(edit.statusCode, 403);
  const other = await f.sub.act('work-orders', { action: 'set-wo-status', work_order_id: String(f.wo3.id), status: 'accepted' });
  assert.equal(other.statusCode, 404);
  const decline = await f.sub.act('work-orders', { action: 'set-wo-status', work_order_id: String(f.wo1.id), status: 'declined' });
  assert.equal(decline.statusCode, 400, 'declining needs a reason');
  const skip = await f.sub.act('work-orders', { action: 'set-wo-status', work_order_id: String(f.wo1.id), status: 'done' });
  assert.equal(skip.statusCode, 409, 'done only after accepted or started');
  await f.sub.must('work-orders', { action: 'set-wo-status', work_order_id: String(f.wo1.id), status: 'accepted' });
  await f.sub.must('work-orders', { action: 'set-wo-status', work_order_id: String(f.wo1.id), status: 'in_progress' });
  await f.sub.must('work-orders', { action: 'set-wo-status', work_order_id: String(f.wo1.id), status: 'done', note: 'All clean' });
  const row = await one('SELECT status, status_note FROM field_work_orders WHERE id=?', [f.wo1.id]);
  assert.equal(row.status, 'done'); assert.equal(row.status_note, 'All clean');
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND kind='work_order' ORDER BY id", [f.job1.id]);
  assert.ok(log.some(l => /Accepted -> In progress/.test(l.said)), log.map(l => l.said).join(' | '));
  const page = await f.sub.b.get(`/field/work-orders?project=${t.projectId}&wo=${f.wo1.id}`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /name="action" value="create-wo"/, 'no create form for a sub');
  const removeDone = await t.act('work-orders', { action: 'remove-wo', work_order_id: String(f.wo1.id) });
  assert.equal(removeDone.statusCode, 409, 'a finished work order stays on the job');
});

test('BUG-043: validation and the owner page (phone-safe cards, no money)', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Lu Linden' });
  const day = tomorrow();
  const noCrew = await t.act('work-orders', { action: 'create-wo', job_id: String(job.id), title: 'X', status: 'dispatched' });
  assert.equal(noCrew.statusCode, 400);
  const backwards = await t.act('work-orders', { action: 'create-wo', job_id: String(job.id), title: 'X', scheduled_start: `${day}T10:00`, scheduled_end: `${day}T09:00` });
  assert.equal(backwards.statusCode, 400);
  const badWhen = await t.act('work-orders', { action: 'create-wo', job_id: String(job.id), title: 'X', scheduled_start: 'tomorrow' });
  assert.equal(badWhen.statusCode, 400);
  const dup = await t.must('work-orders', { action: 'create-crew', name: 'Crew A' });
  assert.ok(dup.id);
  assert.equal((await t.act('work-orders', { action: 'create-crew', name: 'Crew A' })).statusCode, 409);
  const made = await t.must('work-orders', { action: 'create-wo', job_id: String(job.id), title: 'Inspect flashing', scheduled_start: `${day}T07:30` });
  const page = await t.b.get(`/field/work-orders?project=${t.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /class="r11-wo-card/);
  assert.match(page.body, /Inspect flashing/);
  assert.doesNotMatch(page.body, /<table/, 'cards, not a wide table');
  assert.deepEqual(wo.whenOf('', 'Start'), null);
  assert.equal((await wo.readWorkOrder(t.scope, made.id)).start_local, `${day}T07:30`);
});
