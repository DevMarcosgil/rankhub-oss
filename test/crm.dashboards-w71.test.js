// GHL parity W7.1 (database): named dashboards, access by role, elements, widget settings and the export gate, over real rows.
// Same harness as test/crm.dashboard-widgets.test.js. The pure rules (SQL building, embeds, time zones, trends) are in
// test/crm.dashboards-w71.pure.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['crm'], { source: 'owner' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const post = (tool, payload, browser = b) => browser.post(url(tool), payload);
  const must = async (tool, payload, browser = b) => { const r = await post(tool, payload, browser); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const asRole = async (role, mail) => {
    const id = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [workspaceId, mail, hashPassword('longenough123'), role])).insertId;
    return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, workspaceId)}` }) };
  };
  return { workspaceId, userId, projectId, b, read, must, post, asRole, url };
}

test('GHL-019: a dashboard is created, listed, renamed and deleted; names are unique per project', async () => {
  const t = await tenant('w71a@example.com');
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Sales team' });
  assert.ok(made.id > 0);
  let vm = await t.read('dashboards');
  assert.deepEqual(vm.extra.dashboards.map((d) => d.name), ['My dashboard', 'Sales team']);
  assert.equal((await t.post('dashboards', { action: 'create-dashboard', name: 'Sales team' })).statusCode, 409);
  assert.equal((await t.post('dashboards', { action: 'create-dashboard', name: '   ' })).statusCode, 400);
  await t.must('dashboards', { action: 'rename-dashboard', d: made.id, name: 'Sales' });
  vm = await t.read('dashboards', `&d=${made.id}`);
  assert.equal(vm.extra.selected.name, 'Sales');
  await t.must('dashboards', { action: 'delete-dashboard', d: made.id });
  assert.deepEqual((await t.read('dashboards')).extra.dashboards.map((d) => d.name), ['My dashboard']);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboards WHERE workspace_id=?', [t.workspaceId]))[0].n), 0);
});

test('GHL-019/020: another workspace and another project of the same workspace cannot open, change or see a dashboard', async () => {
  const a = await tenant('w71b@example.com');
  const made = await a.must('dashboards', { action: 'create-dashboard', name: 'Private' });
  const other = await tenant('w71c@example.com');
  assert.equal((await other.post('dashboards', { action: 'rename-dashboard', d: made.id, name: 'Hacked' })).statusCode, 404);
  assert.equal((await other.post('dashboards', { action: 'delete-dashboard', d: made.id })).statusCode, 404);
  assert.deepEqual((await other.read('dashboards')).extra.dashboards.map((d) => d.name), ['My dashboard']);
  // a second project of workspace A: the dashboard belongs to project 1 only
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  const r = await a.b.post(`/crm/dashboards?format=json&project=${p2}`, { action: 'delete-dashboard', d: made.id });
  assert.equal(r.statusCode, 404);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboards WHERE id=?', [made.id]))[0].n), 1, 'still there');
});

test('GHL-020: access by role: none hides it, view cannot change it, edit can, only full changes who can use it', async () => {
  const t = await tenant('w71d@example.com');
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Team' });
  const member = await t.asRole('member', 'm71@example.com');
  const viewer = await t.asRole('viewer', 'v71@example.com');
  // default: a member and a viewer can open it
  assert.ok((await t.read('dashboards')).extra.dashboards.some((d) => d.id === made.id));
  const asMember = async () => (await member.b.get(t.url('dashboards'))).json().extra.dashboards.map((d) => d.id);
  assert.ok((await asMember()).includes(made.id));
  // member: view only, so an element is refused
  assert.equal((await t.post('dashboards', { action: 'add-element', d: made.id, kind: 'sticky', text: 'Hi' }, member.b)).statusCode, 403);
  await t.must('dashboards', { action: 'save-perms', d: made.id, level_member: 'edit', level_viewer: 'none' });
  assert.equal((await t.post('dashboards', { action: 'add-element', d: made.id, kind: 'sticky', text: 'Hi' }, member.b)).statusCode, 200);
  // a member with edit still cannot change who can use it
  assert.equal((await t.post('dashboards', { action: 'save-perms', d: made.id, level_viewer: 'full' }, member.b)).statusCode, 403);
  // the viewer sees nothing of it
  assert.ok(!(await (await viewer.b.get(t.url('dashboards'))).json()).extra.dashboards.some((d) => d.id === made.id));
  // a viewer cannot write at all
  assert.equal((await t.post('dashboards', { action: 'create-dashboard', name: 'Nope' }, viewer.b)).statusCode, 403);
  // an admin is never locked out
  await t.must('dashboards', { action: 'save-perms', d: made.id, level_member: 'none', level_viewer: 'none' });
  assert.ok(!(await asMember()).includes(made.id));
  const admin = await t.asRole('admin', 'a71@example.com');
  assert.ok((await (await admin.b.get(t.url('dashboards'))).json()).extra.dashboards.some((d) => d.id === made.id));
});

test('F-129 / D-A1-093 / D-A1-094: elements are stored as typed (the view escapes them); bad addresses are refused', async () => {
  const t = await tenant('w71e@example.com');
  const sticky = await t.must('dashboards', { action: 'add-element', kind: 'sticky', text: '<script>alert(1)</script> call Dee', color: 'blue' });
  assert.match(sticky.key, /^el_\d+$/);
  const row = (await q('SELECT kind, config FROM crm_dashboard_elements WHERE id=?', [sticky.id]))[0];
  assert.equal(row.kind, 'sticky');
  assert.equal(JSON.parse(row.config).color, 'blue');
  for (const bad of [{ kind: 'image', url: 'javascript:alert(1)' }, { kind: 'image', url: 'http://example.com/a.png' }, { kind: 'embed', url: 'http://example.com/e' }, { kind: 'embed', url: 'https://{{user.name}}.evil.example/x' }, { kind: 'embed', url: 'data:text/html,hi' }, { kind: 'marquee', text: 'x' }]) {
    const r = await t.post('dashboards', { action: 'add-element', ...bad });
    assert.equal(r.statusCode, 400, `${JSON.stringify(bad)} ${r.body}`);
  }
  await t.must('dashboards', { action: 'add-element', kind: 'embed', url: 'https://forms.example.com/e?name={{user.name}}', height: 500 });
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboard_elements WHERE workspace_id=?', [t.workspaceId]))[0].n), 2);
  // the element is on this login's layout, and only theirs: another workspace cannot delete it
  const other = await tenant('w71f@example.com');
  assert.equal((await other.post('dashboards', { action: 'delete-element', widget: sticky.key })).statusCode, 404);
  await t.must('dashboards', { action: 'delete-element', widget: sticky.key });
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboard_elements WHERE id=?', [sticky.id]))[0].n), 0);
});

test('GHL-013 / D-A1-078 / D-A1-080 / D-A1-097: widget and dashboard settings are validated and stored per dashboard', async () => {
  const t = await tenant('w71g@example.com');
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Looks' });
  const set = (payload) => t.post('dashboards', { action: 'save-widget-settings', d: made.id, widget: 'key_numbers', ...payload });
  assert.equal((await set({ theme: 'green', trend_good: 'down', w: 2, h: 2 })).statusCode, 200);
  assert.equal((await set({ theme: 'url(javascript:1)' })).statusCode, 400);
  assert.equal((await set({ chart: 'pie3d' })).statusCode, 400);
  assert.equal((await t.post('dashboards', { action: 'save-widget-settings', d: made.id, widget: 'funnel', theme: 'blue' })).statusCode, 404, 'a widget that is not on the dashboard');
  const stored = (await q("SELECT settings FROM crm_dashboard_settings WHERE workspace_id=? AND dashboard_id=? AND widget_key='key_numbers'", [t.workspaceId, made.id]))[0];
  assert.deepEqual(JSON.parse(stored.settings), { theme: 'green', trend_good: 'down', w: 2, h: 2 });
  assert.equal((await t.post('dashboards', { action: 'save-dashboard-settings', d: made.id, timezone: 'America/New_York' })).statusCode, 200);
  assert.equal((await t.post('dashboards', { action: 'save-dashboard-settings', d: made.id, timezone: 'Mars/Base' })).statusCode, 400);
  // reorder keeps the same widgets and nothing else
  await t.must('dashboards', { action: 'add-element', d: made.id, kind: 'title', text: 'Hello' });
  const widgets = JSON.parse((await q('SELECT widgets FROM crm_dashboards WHERE id=?', [made.id]))[0].widgets);
  assert.equal(widgets.length, 2);
  assert.equal((await t.post('dashboards', { action: 'reorder', d: made.id, order: [...widgets].reverse().join(',') })).statusCode, 200);
  assert.equal((await t.post('dashboards', { action: 'reorder', d: made.id, order: 'funnel,tasks' })).statusCode, 400, 'a drag cannot add widgets');
});

test('D-A1-099: the export needs export access to a named dashboard; the file is a CSV download', async () => {
  const t = await tenant('w71h@example.com');
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Numbers' });
  await t.must('dashboard', { action: 'add-widget', d: made.id, widget: 'funnel' });
  const member = await t.asRole('member', 'm71h@example.com');
  const scope = `project=${t.projectId}&d=${made.id}`;
  const csv = (browser) => browser.get(`/crm/export/dashboard.csv?${scope}`);
  const page = await member.b.get(`/crm/dashboard?${scope}`);
  assert.equal(page.statusCode, 200, 'the member can view the dashboard');
  assert.equal(load(page.body)('a[href*="format=pdf"], a[href*="format=xlsx"], a[href*="format=csv"]').length, 0);
  for (const format of ['csv', 'xlsx', 'pdf', 'html', 'print']) {
    assert.equal((await member.b.get(`/crm/dashboard?${scope}&format=${format}`)).statusCode, 403, format);
  }
  assert.equal((await member.b.get(`/api/v1/tools/crm/dashboard/export.csv?${scope}`)).statusCode, 403);
  assert.equal((await csv(member.b)).statusCode, 403, 'a member has no export tick by default');
  await t.must('dashboards', { action: 'save-perms', d: made.id, level_member: 'view', export_member: 'on' });
  const ok1 = await csv(member.b);
  assert.equal(ok1.statusCode, 200, ok1.body);
  assert.match(String(ok1.headers['content-type']), /text\/csv/);
  assert.match(String(ok1.headers['content-disposition']), /attachment; filename="numbers\.csv"/);
  assert.equal((await member.b.get(`/api/v1/tools/crm/dashboard/export.csv?${scope}`)).statusCode, 200);
  const other = await tenant('w71i@example.com');
  assert.equal((await other.b.get(`/crm/export/dashboard.csv?project=${other.projectId}&d=${made.id}`)).statusCode, 404, 'another workspace cannot export it');
});

test('GHL-023: a my-records-only login sees only its own contacts in Key numbers "New contacts"; the switch narrows anyone', async () => {
  const team = await import('../src/field/team.js');
  const t = await tenant('w71j@example.com');
  const id = (await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'rep71@example.com', 'Riley Rep', hashPassword('longenough123'), 'member'])).insertId;
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId };
  const role = await team.createRole(scope, { name: 'Rep', permissions: ['jobs.view', 'crm.assigned_only'] });
  await team.setUserRole(scope, { user_id: id, role_id: role.id });
  const rep = createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` });
  const add = (name, owner) => q("INSERT INTO crm_contacts (workspace_id, project_id, name, source, owner_id) VALUES (?,?,?, 'manual', ?)", [t.workspaceId, t.projectId, name, owner]);
  await add('Mine One', id); await add('Mine Two', id); await add('Theirs A', null); await add('Theirs B', t.userId); await add('Theirs C', null);
  const newContacts = (vm) => vm.kpis.find((k) => k.label === 'New contacts').value;
  const asRep = (await rep.get(t.url('dashboard'))).json();
  assert.equal(newContacts(asRep), 2, 'only the two contacts it owns');
  assert.equal(newContacts(await t.read('dashboard')), 5, 'the owner sees all five');
  assert.equal(newContacts(await t.read('dashboard', '&qmine=1')), 1, 'the switch narrows the owner to the one contact they own');
  // the new widgets obey the same rule: a restricted login gets no rows of the whole inbox, site traffic or custom records
  await t.must('dashboard', { action: 'add-widget', widget: 'site_visitors' });
  const owner = await t.read('dashboard');
  assert.ok(owner.extra.sections.some((s) => s.key === 'site_visitors'));
  await rep.post(t.url('dashboard'), { action: 'add-widget', widget: 'site_visitors' });
  const restricted = (await rep.get(t.url('dashboard'))).json().extra.sections.find((s) => s.key === 'site_visitors');
  assert.match(restricted.note, /limited to its own records/);
  assert.deepEqual(restricted.kpis, []);
});

test('D-A1-095 / D-A1-078 / F-129: a named dashboard renders its own widgets, elements (escaped), a preview and a chart; a viewer sees it read-only', async () => {
  const t = await tenant('w71k@example.com');
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Board' });
  await t.must('dashboards', { action: 'add-element', d: made.id, kind: 'sticky', text: '<img src=x onerror=alert(1)>', color: 'pink' });
  await t.must('dashboard', { action: 'add-widget', d: made.id, widget: 'lost_reasons' });
  await t.must('dashboards', { action: 'save-widget-settings', d: made.id, widget: 'lost_reasons', chart: 'bar', trend_good: 'down', theme: 'rose', w: 2 });
  const vm = (await t.b.get(`/crm/dashboard?format=json&project=${t.projectId}&d=${made.id}&preview=email_activity`)).json();
  assert.deepEqual(vm.extra.sections.map((s) => s.key).slice(0, 1), ['key_numbers']);
  assert.ok(vm.extra.sections.some((s) => s.element && s.element.kind === 'sticky'));
  assert.equal(vm.extra.sections.find((s) => s.key === 'lost_reasons').theme, 'rose');
  assert.equal(vm.extra.preview.key, 'email_activity');
  assert.equal(vm.extra.dash.named, true);
  const html = await t.b.get(`/crm/dashboard?project=${t.projectId}&d=${made.id}`);
  assert.equal(html.statusCode, 200);
  assert.ok(!html.body.includes('<img src=x onerror=alert(1)>'), 'the note is escaped');
  assert.ok(html.body.includes('&lt;img src=x onerror=alert(1)&gt;'));
  // a different workspace cannot open it; a viewer can open it but not change it
  const other = await tenant('w71l@example.com');
  assert.equal((await other.b.get(`/crm/dashboard?format=json&project=${other.projectId}&d=${made.id}`)).json().state, 'empty');
  const viewer = await t.asRole('viewer', 'v71k@example.com');
  assert.equal((await viewer.b.get(`/crm/dashboard?format=json&project=${t.projectId}&d=${made.id}`)).json().state, 'ok');
  assert.equal((await viewer.b.post(`/crm/dashboard?format=json&project=${t.projectId}`, { action: 'add-widget', d: made.id, widget: 'funnel' })).statusCode, 403);
});

test('dashboard and appointment report filters submit read-only in the current project and dashboard', async () => {
  const t = await tenant('classic-report-filters@example.com');
  const dash = await t.must('dashboards', { action: 'create-dashboard', name: 'Sales overview' });
  const r = await t.b.get(`/crm/dashboard?project=${t.projectId}&d=${dash.id}&range=1m&qmine=1`);
  assert.equal(r.statusCode, 200);
  const dashboard = load(r.body);
  const filters = dashboard('form.controls');
  assert.equal(filters.attr('method'), 'get');
  assert.equal(filters.find('[name=d]').val(), String(dash.id));
  assert.equal(filters.find('[name=project]').val(), String(t.projectId));
  assert.equal(filters.find('[name=range]:checked').val(), '1m');
  assert.equal(filters.find('[name=qmine]').prop('checked'), true);
  assert.equal(dashboard('[name=qsource]').filter((_, el) => dashboard(el).closest('form').attr('method') === 'get').length, 1);

  const searched = await t.read('dashboard', `&d=${dash.id}&range=1y&pipeline=all&quser=&qsource=&qmine=1`);
  assert.equal(searched.extra.dash.id, dash.id);
  assert.equal(searched.extra.range, '1y');
  assert.equal(searched.extra.quick.mine, true);

  const appts = await t.b.get(`/crm/appointment-report?project=${t.projectId}&basis=added`);
  assert.equal(appts.statusCode, 200);
  const appointmentFilters = load(appts.body)('form.controls');
  assert.equal(appointmentFilters.attr('method'), 'get');
  assert.equal(appointmentFilters.find('[name=basis]').val(), 'added');
  assert.equal(appointmentFilters.find('[name=run]').length, 0);
});
