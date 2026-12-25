// GHL parity lane 8 (database): the customizable CRM dashboard, the appointment report, the attribution depth and the
// emailed CRM report, over real rows. Every widget is checked for its math, its empty state, the date filter, the
// pipeline filter and workspace isolation; the layout is per login; the schedule goes through the Reports email job.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const W71_OPTIONAL = ['lost_reasons', 'email_activity', 'sms_activity', 'conversation_sla', 'call_activity', 'site_visitors', 'appointments_by_service', 'rentals_activity', 'utm_attribution'];

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const post = (tool, payload, browser = b) => browser.post(url(tool), payload);
  const asRole = async (role, mail) => {
    const id = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [workspaceId, mail, hashPassword('longenough123'), role])).insertId;
    return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, workspaceId)}` }) };
  };
  return { workspaceId, userId, projectId, b, read, must, post, asRole };
}
const section = (vm, key) => vm.extra.sections.find((s) => s.key === key);
const kpi = (vm, label) => vm.kpis.find((k) => k.label === label)?.value;
const rowsOf = (vm, key, i = 0) => section(vm, key).tables[i].rows;

// Contact Dee with three deals: one won (10 days from creation to close), one lost, one open; one open deal 400 days old.
async function seed(t) {
  const c = await t.must('contacts', { action: 'create', name: 'Dee' });
  const stages = (await t.read('pipelines')).extra.stages;
  const won = await t.must('pipelines', { action: 'create-deal', title: 'Won', contact_id: c.id, stage_id: stages[0].id, amount_cents: 100000 });
  const lost = await t.must('pipelines', { action: 'create-deal', title: 'Lost', contact_id: c.id, stage_id: stages[0].id, amount_cents: 300000 });
  const open = await t.must('pipelines', { action: 'create-deal', title: 'Open', contact_id: c.id, stage_id: stages[1].id, amount_cents: 50000 });
  await t.must('pipelines', { action: 'set-status', opportunity_id: won.id, status: 'won' });
  const reason = await t.must('custom-fields', { action: 'create-lost-reason', name: 'Price' });
  await t.must('pipelines', { action: 'set-status', opportunity_id: lost.id, status: 'lost', lost_reason_id: reason.id });
  await q("UPDATE crm_opportunities SET created_at = NOW(3) - INTERVAL 10 DAY, closed_at = NOW(3), closed_at_source = 'event' WHERE id = ?", [won.id]);
  const old = await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status, created_at) VALUES (?,?,?,?,?,?,'open', NOW(3) - INTERVAL 400 DAY)", [t.workspaceId, t.projectId, c.id, stages[1].id, 'Ancient', 7000]);
  return { contact: c, stages, won, lost, open, oldDeal: old.insertId };
}

test('dashboard: no saved layout shows all twelve widgets in the standard order, classic tables first; an empty project says so', async () => {
  const a = await tenant('owner-a@example.com');
  const vm = await a.read('dashboard', '&range=1m');
  assert.deepEqual(vm.extra.sections.map((s) => s.key), ['key_numbers', 'stages_distribution', 'new_contacts_by_source', 'appointments_by_status', 'opportunity_status', 'opportunity_value', 'conversion_rate', 'funnel', 'tasks', 'manual_actions', 'lead_source_report', 'sales_efficiency']);
  assert.equal(vm.extra.layout.saved, false);
  assert.deepEqual(vm.tables.slice(0, 3).map((t) => t.title), ['Open pipeline by stage', 'New contacts by how they arrived', 'Appointments by status']);
  assert.equal(vm.source.cost, 0);
  // Empty states: zeros and dashes, never invented figures.
  assert.equal(kpi(vm, 'New contacts'), 0); assert.equal(kpi(vm, 'Win rate'), '—');
  assert.equal(kpi(vm, 'Lead to opportunity'), '—'); assert.equal(kpi(vm, 'Open tasks'), 0); assert.equal(kpi(vm, 'Manual actions open'), 0);
  assert.equal(rowsOf(vm, 'opportunity_status').reduce((n, r) => n + r.deals, 0), 0);
  assert.equal(section(vm, 'funnel').tables[0].rows[0].count, 0);
  assert.match(section(vm, 'funnel').tables[0].note, /No data/);
  assert.deepEqual(rowsOf(vm, 'lead_source_report'), []); assert.equal(kpi(vm, 'Average days to win'), '—');
  const page = await a.b.get(`/crm/dashboard?project=${a.projectId}&range=1m`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Customize this dashboard/); assert.match(page.body, /Opportunity status/);
});

test('dashboard widgets: status, value, conversion, funnel, lead sources, sales efficiency, tasks and manual actions from real rows', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await seed(a);
  // Another login's data in another workspace must never appear here.
  const other = await tenant('owner-b@example.com');
  await seed(other);
  const user2 = await a.asRole('member', 'worker@example.com');
  await q("INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, completed_at, assignee_id) VALUES (?,?,?,?,NOW() - INTERVAL 2 DAY,NULL,?), (?,?,?,?,NOW() + INTERVAL 3 DAY,NULL,?), (?,?,?,?,NULL,NOW() - INTERVAL 1 DAY,?)",
    [a.workspaceId, a.projectId, s.contact.id, 'Overdue', a.userId, a.workspaceId, a.projectId, s.contact.id, 'Later', user2.id, a.workspaceId, a.projectId, s.contact.id, 'Done', user2.id]);
  await q("INSERT INTO crm_manual_actions (workspace_id, project_id, contact_id, kind, assignee_id, due_at, status, done_at) VALUES (?,?,?,'call',?,NOW() - INTERVAL 1 DAY,'open',NULL), (?,?,?,'sms',?,NOW(),'done',NOW() - INTERVAL 1 DAY)",
    [a.workspaceId, a.projectId, s.contact.id, a.userId, a.workspaceId, a.projectId, s.contact.id, a.userId]);

  const vm = await a.read('dashboard', '&range=1m');
  const st = Object.fromEntries(rowsOf(vm, 'opportunity_status').map((r) => [r.status, r.deals]));
  assert.deepEqual(st, { Open: 1, Won: 1, Lost: 1, Abandoned: 0 }, 'the 400 day old open deal is outside the window');
  const val = Object.fromEntries(rowsOf(vm, 'opportunity_value').map((r) => [r.status, r.value]));
  assert.deepEqual(val, { Open: '$500.00', Won: '$1,000.00', Lost: '$3,000.00', Abandoned: '$0.00' });
  assert.equal(kpi(vm, 'Opportunity value'), '$4,500.00');
  assert.equal(kpi(vm, 'Lead to opportunity'), '100%'); assert.equal(kpi(vm, 'Opportunity to won'), '33.3%'); assert.equal(kpi(vm, 'Win rate (closed)'), '50%');
  assert.deepEqual(section(vm, 'funnel').tables[0].rows.map((r) => [r.step, r.count]), [['Leads', 1], ['With an opportunity', 1], ['Won', 1]]);
  const src = rowsOf(vm, 'lead_source_report')[0];
  assert.equal(src.source, 'manual'); assert.equal(src.leads, 1); assert.equal(src.opportunities, 4, 'every deal of the contact counts, whenever created'); assert.equal(src.won, 1); assert.equal(src.value, '$1,000.00');
  assert.equal(kpi(vm, 'Average deal size'), '$1,000.00'); assert.equal(kpi(vm, 'Average days to win'), 10);
  assert.equal(kpi(vm, 'Open tasks'), 2); assert.equal(kpi(vm, 'Overdue tasks'), 1, 'one overdue open task'); assert.equal(kpi(vm, 'Tasks completed'), 1);
  const byAssignee = Object.fromEntries(rowsOf(vm, 'tasks').map((r) => [r.assignee, [r.open, r.overdue, r.done]]));
  assert.equal(Object.keys(byAssignee).length, 2);
  assert.equal(kpi(vm, 'Manual actions open'), 1); assert.equal(kpi(vm, 'Manual actions overdue'), 1); assert.equal(kpi(vm, 'Manual actions done'), 1);
  assert.deepEqual(rowsOf(vm, 'manual_actions').map((r) => [r.kind, r.open, r.done]), [['call', 1, 0], ['sms', 0, 1]]);
  assert.deepEqual(rowsOf(vm, 'stages_distribution').filter((r) => r.deals).map((r) => r.deals), [2], 'stages show current open deals whatever their age: the open one and the 400 day old one');

  // Date filter: "all" brings the 400 day old open deal back; a one month window leaves it out.
  const all = await a.read('dashboard', '&range=all');
  assert.equal(Object.fromEntries(rowsOf(all, 'opportunity_status').map((r) => [r.status, r.deals])).Open, 2);
  // Isolation: workspace B's identical data did not double anything above.
  assert.equal(section(vm, 'lead_source_report').tables[0].rows.length, 1);
});

test('dashboard: pipeline filter narrows deal widgets and the deal key numbers; another workspace\'s pipeline id is ignored', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await seed(a);
  const p2 = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [a.workspaceId, a.projectId, 'Repairs']);
  const st2 = await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,'open')", [a.workspaceId, p2.insertId, 'Called', 0]);
  await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status) VALUES (?,?,?,?,?,?,'open')", [a.workspaceId, a.projectId, s.contact.id, st2.insertId, 'Gutter', 25000]);
  const both = await a.read('dashboard', '&range=1m');
  assert.equal(Object.fromEntries(rowsOf(both, 'opportunity_status').map((r) => [r.status, r.deals])).Open, 2);
  const one2 = await a.read('dashboard', `&range=1m&pipeline=${p2.insertId}`);
  assert.deepEqual(Object.fromEntries(rowsOf(one2, 'opportunity_status').map((r) => [r.status, r.deals])), { Open: 1, Won: 0, Lost: 0, Abandoned: 0 });
  assert.equal(kpi(one2, 'Open pipeline'), '$250.00'); assert.equal(kpi(one2, 'Won'), '$0.00'); assert.equal(kpi(one2, 'Win rate'), '—');
  assert.deepEqual(rowsOf(one2, 'stages_distribution').map((r) => r.pipeline), ['Repairs']);
  assert.equal(one2.extra.pipelineName, 'Repairs');
  const other = await tenant('owner-b@example.com');
  const bp = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [other.workspaceId, other.projectId, 'Theirs']);
  const foreign = await a.read('dashboard', `&range=1m&pipeline=${bp.insertId}`);
  assert.equal(foreign.extra.pipelineId, null, 'a pipeline of another workspace is not a filter');
  assert.equal(Object.fromEntries(rowsOf(foreign, 'opportunity_status').map((r) => [r.status, r.deals])).Open, 2);
});

test('dashboard layout: add, remove, reorder per login; saved date range and pipeline; reset; unknown widgets and viewers refused', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  let r = await a.post('dashboard', { action: 'remove-widget', widget: 'tasks' });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().result.widgets.length, 11);
  r = await a.post('dashboard', { action: 'move-up', widget: 'funnel' });
  assert.equal(r.statusCode, 200, r.body);
  let vm = await a.read('dashboard');
  assert.equal(vm.extra.layout.saved, true);
  assert.ok(!vm.extra.sections.some((s) => s.key === 'tasks'), 'the removed widget is gone');
  const keys = vm.extra.sections.map((s) => s.key);
  assert.ok(keys.indexOf('funnel') < keys.indexOf('conversion_rate'), 'funnel moved above conversion rate');
  assert.deepEqual(vm.extra.available.map((w) => w.key), ['tasks', 'ads_google', 'ads_meta', ...W71_OPTIONAL, 'database_health']); // KW Wave 1 F1: the Database Health widget joins the gallery, last
  assert.equal(kpi(vm, 'Open tasks'), undefined);
  // Per login: workspace B (and any other user) still sees the standard dashboard.
  assert.equal((await b.read('dashboard')).extra.sections.length, 12);
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_dashboard_layouts WHERE workspace_id=?', [b.workspaceId])).n, 0);
  assert.equal((await one('SELECT user_id FROM crm_dashboard_layouts WHERE workspace_id=?', [a.workspaceId])).user_id, a.userId);
  // Add back; adding twice changes nothing.
  assert.equal((await a.post('dashboard', { action: 'add-widget', widget: 'tasks' })).json().result.widgets.length, 12);
  assert.equal((await a.post('dashboard', { action: 'add-widget', widget: 'tasks' })).json().result.widgets.length, 12);
  // Saved filters become the default when the page is opened with no range or pipeline in the URL.
  const p2 = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [a.workspaceId, a.projectId, 'Repairs']);
  r = await a.post('dashboard', { action: 'save-filters', range: '1y', pipeline: String(p2.insertId) });
  assert.equal(r.statusCode, 200, r.body);
  vm = await a.read('dashboard');
  assert.equal(vm.extra.range, '1y'); assert.equal(vm.extra.pipelineId, p2.insertId);
  vm = await a.read('dashboard', '&range=1m&pipeline=all');
  assert.equal(vm.extra.range, '1m'); assert.equal(vm.extra.pipelineId, null, 'the URL wins over the saved default');
  // Reset returns to the standard dashboard.
  assert.equal((await a.post('dashboard', { action: 'reset-layout' })).statusCode, 200);
  vm = await a.read('dashboard');
  assert.equal(vm.extra.layout.saved, false); assert.equal(vm.extra.sections.length, 12);
  // Refusals: unknown widget 400, the last widget cannot go, a viewer cannot change a layout.
  assert.equal((await a.post('dashboard', { action: 'add-widget', widget: 'made_up' })).statusCode, 400);
  assert.equal((await a.post('dashboard', { action: 'nope' })).statusCode, 400);
  await q("INSERT INTO crm_dashboard_layouts (workspace_id, project_id, user_id, widgets) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE widgets=VALUES(widgets)", [a.workspaceId, a.projectId, a.userId, JSON.stringify(['funnel'])]);
  r = await a.post('dashboard', { action: 'remove-widget', widget: 'funnel' });
  assert.equal(r.statusCode, 400); assert.match(r.json().error, /at least one widget/);
  const viewer = await a.asRole('viewer', 'viewer@example.com');
  assert.equal((await a.post('dashboard', { action: 'add-widget', widget: 'tasks' }, viewer.b)).statusCode, 403);
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_dashboard_layouts WHERE user_id=?', [viewer.id])).n, 0);
});

test('dashboard money: a login without money.view sees counts, never sums, in every widget', async () => {
  const a = await tenant('owner-a@example.com');
  await seed(a);
  const team = await import('../src/field/team.js');
  const crew = await a.asRole('member', 'crew@example.com');
  const sc = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId };
  await team.seedDefaultRoles(sc);
  const role = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [a.workspaceId]);
  await team.setUserRole(sc, { user_id: crew.id, role_id: role.id });
  const owner = await a.b.get(`/crm/dashboard?format=json&project=${a.projectId}&range=1m`);
  assert.match(owner.body, /\$1,000\.00/, 'the fixture bites: the owner sees dollars');
  const r = await crew.b.get(`/crm/dashboard?format=json&project=${a.projectId}&range=1m`);
  assert.equal(r.statusCode, 200, r.body);
  assert.doesNotMatch(r.body, /\$\d/, 'no dollar amount anywhere in the reply');
  assert.doesNotMatch(r.body, /"cents"/);
  const vm = r.json();
  assert.equal(kpi(vm, 'Opportunity value'), undefined); assert.equal(kpi(vm, 'Average deal size'), undefined); assert.equal(kpi(vm, 'Open pipeline'), 'Hidden');
  assert.deepEqual(rowsOf(vm, 'opportunity_value').map((x) => Object.keys(x).sort().join()), Array(4).fill('deals,status'));
  assert.equal(rowsOf(vm, 'opportunity_status').find((x) => x.status === 'Won').deals, 1, 'counts stay');
});

test('dashboard layout is what a scheduled copy renders; the schedule goes through Reports with its gates', async () => {
  const a = await tenant('owner-a@example.com');
  await seed(a);
  await q("INSERT INTO crm_dashboard_layouts (workspace_id, project_id, user_id, widgets) VALUES (?,?,?,?)", [a.workspaceId, a.projectId, a.userId, JSON.stringify(['funnel', 'conversion_rate'])]);
  // The emailed copy has no login: it renders the creator's layout.
  const { renderReport } = await import('../src/tools/reports.js');
  const data = await renderReport({ id: 0, workspace_id: a.workspaceId, project_id: a.projectId, widgets: JSON.stringify(['crm/dashboard', 'crm/appointment-report']), compare_to: 'none', created_by: a.userId });
  assert.deepEqual(data.widgets.map((w) => w.key), ['crm/dashboard', 'crm/appointment-report']);
  assert.deepEqual(data.widgets[0].vm.tables.map((t) => t.title), ['Funnel']);
  assert.equal(data.widgets[1].vm.state, 'ok');

  // Schedule: creates one Reports row for this login and queues the existing report_email job.
  let r = await a.post('dashboard', { action: 'email-report', schedule: 'weekly', recipient: 'boss@example.com' });
  assert.equal(r.statusCode, 200, r.body); assert.match(r.json().result, /scheduled weekly/);
  const rep = await one('SELECT * FROM reports WHERE workspace_id=?', [a.workspaceId]);
  assert.equal(rep.schedule, 'weekly'); assert.equal(rep.recipient, 'boss@example.com'); assert.equal(rep.created_by, a.userId); assert.deepEqual([].concat(typeof rep.widgets === 'string' ? JSON.parse(rep.widgets) : rep.widgets), ['crm/dashboard']);
  const job = await one("SELECT state, payload FROM jobs WHERE type='report_email' AND workspace_id=?", [a.workspaceId]);
  assert.equal(job.state, 'queued'); assert.equal((typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload).reportId, rep.id);
  // Doing it again updates the same report and keeps one queued job.
  r = await a.post('dashboard', { action: 'email-report', schedule: 'monthly', recipient: 'boss@example.com' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await one('SELECT COUNT(*) AS n FROM reports WHERE workspace_id=?', [a.workspaceId])).n, 1);
  assert.equal((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='report_email' AND state='queued' AND workspace_id=?", [a.workspaceId])).n, 1);
  // Gates: recipient must be an address, a schedule needs one, publish permission is required, "none" stops the emails.
  assert.equal((await a.post('dashboard', { action: 'email-report', schedule: 'weekly', recipient: 'not-an-email' })).statusCode, 400);
  assert.equal((await a.post('dashboard', { action: 'email-report', schedule: 'weekly', recipient: '' })).statusCode, 400);
  const member = await a.asRole('member', 'member@example.com');
  r = await a.post('dashboard', { action: 'email-report', schedule: 'weekly', recipient: 'x@example.com' }, member.b);
  assert.equal(r.statusCode, 403); assert.match(r.json().error, /publish permission/);
  assert.equal((await one('SELECT COUNT(*) AS n FROM reports WHERE workspace_id=?', [a.workspaceId])).n, 1);
  r = await a.post('dashboard', { action: 'email-report', schedule: 'none', recipient: '' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='report_email' AND state='queued' AND workspace_id=?", [a.workspaceId])).n, 0);
  assert.equal((await one('SELECT schedule FROM reports WHERE id=?', [rep.id])).schedule, 'none');
  // The appointment report schedules the same way, as its own report.
  r = await a.post('appointment-report', { action: 'email-report', schedule: 'daily', recipient: 'boss@example.com' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual((await q("SELECT widgets FROM reports WHERE workspace_id=? AND name LIKE 'Appointment%'", [a.workspaceId])).map((x) => (typeof x.widgets === 'string' ? JSON.parse(x.widgets) : x.widgets)), [['crm/appointment-report']]);
});

async function seedAppointments(t) {
  const mkCal = async (name, owner, tz = 'UTC') => (await q('INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret, owner_user_id) VALUES (?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, randomBytes(16).toString('hex'), name, tz, '{}', randomBytes(32).toString('hex'), owner])).insertId;
  const contact = (await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES (?,?,?, 'manual')", [t.workspaceId, t.projectId, 'Pat'])).insertId;
  const day = 86400000;
  const appt = async (cal, status, daysFromNow, extra = {}) => {
    const start = Date.now() + daysFromNow * day;
    return (await q('INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, status, source, request_key, payload_hash, manage_hash, assigned_user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [t.workspaceId, t.projectId, cal, contact, 'Visit', start, start + 1800000, start, start + 1800000, status, extra.source || 'booking', randomUUID(), randomBytes(32).toString('hex'), randomBytes(32).toString('hex'), extra.assigned ?? null])).insertId;
  };
  return { mkCal, appt };
}

test('appointment report: statuses by calendar and owner, show rate, date filters, calendar and owner filters, isolation, empty state', async () => {
  const a = await tenant('owner-a@example.com');
  const empty = await a.read('appointment-report', '&range=1m');
  assert.equal(kpi(empty, 'Booked'), 0); assert.equal(kpi(empty, 'Show rate'), '—'); assert.match(empty.flash, /No appointments/);
  assert.deepEqual(empty.tables[1].rows, []);

  const { mkCal, appt } = await seedAppointments(a);
  const est = await mkCal('Estimates', a.userId); const rep = await mkCal('Repairs', null);
  const helper = await a.asRole('member', 'helper@example.com');
  await appt(est, 'showed', -5); await appt(est, 'showed', -6); await appt(est, 'noshow', -7); await appt(est, 'confirmed', 3);
  await appt(rep, 'cancelled', -2, { source: 'manual', assigned: helper.id }); await appt(rep, 'confirmed', -400);
  // A second workspace's appointments never count here.
  const other = await tenant('owner-b@example.com');
  const o = await seedAppointments(other);
  const ocal = await o.mkCal('Theirs', other.userId); await o.appt(ocal, 'showed', -1);

  const vm = await a.read('appointment-report', '&range=1m');
  assert.equal(kpi(vm, 'Booked'), 5, 'four on Estimates and one cancelled on Repairs; the 400 day old one is outside the window');
  assert.equal(kpi(vm, 'Confirmed'), 1); assert.equal(kpi(vm, 'Showed'), 2); assert.equal(kpi(vm, 'No-show'), 1); assert.equal(kpi(vm, 'Cancelled'), 1);
  assert.equal(kpi(vm, 'Show rate'), '66.7%'); assert.equal(kpi(vm, 'Cancelled share'), '20%');
  const cal = Object.fromEntries(vm.tables[1].rows.map((r) => [r.calendar, r]));
  assert.equal(cal.Estimates.booked, 4); assert.equal(cal.Estimates.showed, 2); assert.equal(cal.Repairs.cancelled, 1); assert.ok(!cal.Theirs);
  const owners = Object.fromEntries(vm.tables[2].rows.map((r) => [r.user, r.booked]));
  assert.equal(Object.values(owners).reduce((n, v) => n + v, 0), 5); assert.equal(owners[Object.keys(owners).find((k) => owners[k] === 4)], 4, 'the Estimates owner has the four');
  assert.deepEqual(vm.tables[3].rows.map((r) => [r.calendar, r.cancelled]), [['Repairs', 1]]);
  assert.equal(vm.tables[6].rows.length, 5);

  assert.equal(kpi(await a.read('appointment-report', `&range=1m&calendar=${rep}`), 'Booked'), 1);
  assert.equal(kpi(await a.read('appointment-report', `&range=1m&user=${helper.id}`), 'Booked'), 1, 'assigned person beats the calendar owner');
  assert.equal(kpi(await a.read('appointment-report', `&range=1m&user=${a.userId}`), 'Booked'), 4);
  assert.equal(kpi(await a.read('appointment-report', `&range=1m&calendar=${ocal}`), 'Booked'), 5, 'another workspace\'s calendar id narrows nothing and shows nothing of theirs');
  // Date filters: appointment time window, then the day each was booked (all created today).
  const ymd = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  assert.equal(kpi(await a.read('appointment-report', `&from=${ymd(-10)}&to=${ymd(-3)}`), 'Booked'), 3, 'only the three in the past ten to three days');
  assert.equal(kpi(await a.read('appointment-report', `&range=1m&basis=added`), 'Booked'), 6, 'booked today, so the old one is in too');
  assert.equal(kpi(await a.read('appointment-report', `&from=${ymd(1)}&basis=added`), 'Booked'), 0);
  const bad = await a.b.get(`/crm/appointment-report?format=json&project=${a.projectId}&from=${ymd(-1)}&to=${ymd(-9)}`);
  assert.equal(bad.statusCode, 400); assert.match(bad.json().message, /before the start/);
  const page = await a.b.get(`/crm/appointment-report?project=${a.projectId}&range=1m`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Email this report on a schedule/); assert.match(page.body, /All calendars/);
});

test('attribution: first vs latest touch side by side, campaigns, custom dates', async () => {
  const a = await tenant('owner-a@example.com');
  const stages = (await a.read('pipelines')).extra.stages;
  const form = await a.must('lead-forms', { action: 'create', title: 'Quote', stage_id: stages[0].id });
  const v = createBrowser(app);
  const post = (body) => v.post(`/f/${form.token}`, { request_key: randomUUID(), ...body }, { accept: 'application/json' });
  assert.equal((await post({ name: 'Ann', email: 'ann@rankhub-fixtures.com', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'Fall Roofs' })).statusCode, 200);
  assert.equal((await post({ name: 'Ann', email: 'ann@rankhub-fixtures.com', utm_source: 'facebook', utm_medium: 'social' })).statusCode, 200);
  assert.equal((await post({ name: 'Bo', email: 'bo@rankhub-fixtures.com', referrer: 'https://nextdoor.com/post/1' })).statusCode, 200);
  const vm = await a.read('attribution', '&range=1m');
  const t = Object.fromEntries(vm.tables.map((x) => [x.title, x]));
  const cmp = Object.fromEntries(t['First touch vs latest touch'].rows.map((r) => [r.channel, r]));
  assert.deepEqual([cmp['google / cpc'].first, cmp['google / cpc'].latest, cmp['google / cpc'].shift], [1, 0, -1]);
  assert.deepEqual([cmp['facebook / social'].first, cmp['facebook / social'].latest], [0, 1]);
  assert.deepEqual(t['Campaigns (first touch)'].rows.map((r) => [r.campaign, r.leads]), [['fall roofs', 1]]);
  assert.equal(kpi(vm, 'Leads whose channel changed'), 1);
  // Custom window in the future: nothing, with the empty message; the same page for another workspace stays empty.
  const ymd = (d) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  const future = await a.read('attribution', `&from=${ymd(2)}`);
  assert.equal(kpi(future, 'Leads'), 0); assert.match(future.flash, /No contacts/);
  const b = await tenant('owner-b@example.com');
  assert.equal(kpi(await b.read('attribution', '&range=1m'), 'Leads'), 0);
});
