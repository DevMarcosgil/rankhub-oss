// GHL parity W8.4 (member portal), against a real database: the per-app switches (courses, communities, appointments), the browser icon
// and page language, the appointments page, staff grants from the contact record (D-A4-145), refusals for a viewer, tenant isolation, and
// the MCP tools. The whole feature is behind CRM_MEMBERS_PORTAL_W84 (config.crm.membersPortalW84), which these tests switch on and off.
// Every name and address below is invented (example.com).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { hashPassword } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { toRestCall } = await import('../src/api/mcp-tools.js');

const members = await import('../src/memberships/members.js');
const courses = await import('../src/memberships/courses.js');
const { tick } = await import('../src/jobs.js');

let app;
const FLAG_WAS = config.crm.membersPortalW84;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.membersPortalW84 = FLAG_WAS; await app?.close(); await closePool(); });
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); resetRateLimits(); config.crm.membersPortalW84 = true; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url('memberships'), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must, url };
}
// A user with a given role in the same workspace (the deal-record test uses the same shape).
async function staffUser(t, role) {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `w84${seq}@example.com`, `Staff ${seq}`, hashPassword('longenough123'), role])).insertId);
  return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const visitor = () => createBrowser(app);
const P = (token, path = '') => `/share/member/${token}${path}`;
const J = (path) => `${path}${path.includes('?') ? '&' : '?'}format=json`;

// A course with one published lesson, an offer that grants it, a member with a live link.
async function portalMember(a, { courseTitle = 'Roof care basics', email = 'pat@example.com' } = {}) {
  const course = await a.must({ action: 'save-course', title: courseTitle });
  const cat = await a.must({ action: 'save-category', course_id: course.id, title: 'Start here' });
  await a.must({ action: 'save-lesson', course_id: course.id, category_id: cat.id, title: 'Welcome', kind: 'text', body: 'Hello.' });
  await a.must({ action: 'set-course-status', course_id: course.id, status: 'published' });
  const offer = await a.must({ action: 'save-offer', title: 'Roof care offer', course_ids: [String(course.id)] });
  const m = await a.must({ action: 'add-member', name: 'Pat Example', email });
  const link = await a.must({ action: 'make-link', member_id: m.id });
  await a.must({ action: 'grant-offer', member_id: m.id, offer_id: offer.id });
  return { course, offer, member: m, token: link.token };
}
const areas = (a, body) => a.act({ action: 'save-portal-areas', ...body });
// Calendar and appointments rows made straight in SQL: the portal reads them, the staff code is not under test here.
async function appointmentFor(t, contactId, { startMs, status = 'confirmed', title = 'Roof walk' } = {}) {
  let cal = await one('SELECT id FROM crm_calendars WHERE workspace_id=? AND project_id=? LIMIT 1', [t.workspaceId, t.projectId]);
  if (!cal) {
    const r = await q(`INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?,?,?,?,?)`,
      [t.workspaceId, t.projectId, `tk${seq += 1}`.padEnd(32, 'x').slice(0, 32), 'Estimates', 'America/New_York', '{}', 'k'.repeat(64)]);
    cal = { id: r.insertId };
  }
  const now = Date.now();
  await q(`INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, status, source, request_key, payload_hash, manage_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,'manual',?,?,?)`, [t.workspaceId, t.projectId, cal.id, contactId, title, startMs ?? now + 86400000, (startMs ?? now + 86400000) + 3600000, startMs ?? now + 86400000, (startMs ?? now + 86400000) + 3600000, status,
    `rk-${seq += 1}-${Math.random().toString(36).slice(2, 10)}`.padEnd(36, '0').slice(0, 36), 'h'.repeat(64), 'm'.repeat(64)]);
}

test('flag off: the areas, icon, language, contact panel and appointments page stay off and the save is refused', async () => {
  config.crm.membersPortalW84 = false;
  const t = await tenant('owner-off@example.com');
  const pm = await portalMember(t);
  const r = await areas(t, { app_courses: false });
  assert.equal(r.statusCode, 400, r.body); // the W8.4 action is unknown with the flag off (as before)
  assert.equal(members.appsOf({ app_courses: 0 }).courses, true, 'flag off: courses stay on whatever the row says');
  const contact = await one('SELECT contact_id FROM mem_members WHERE id=?', [pm.member.id]);
  const panel = await t.b.get(t.url('contacts', `&contact=${contact.contact_id}`));
  assert.equal(panel.statusCode, 200, panel.body);
  assert.equal(panel.json().extra?.memberPortal ?? null, null, 'no contact panel with the flag off');
  const page = await visitor().get(P(pm.token));
  assert.match(page.body, /<html lang="en"/);
  assert.match(page.body, /rel="icon" href="\/share\/member\/[^"]+\/icon\.svg"/);
  assert.equal((await visitor().get(P(pm.token, '/appointments'))).statusCode, 404);
});

test('owner switches areas off: the portal hides courses and communities, their pages answer as missing, and only the saved fields change', async () => {
  const t = await tenant('owner-areas@example.com');
  const pm = await portalMember(t);
  const grp = await t.must({ action: 'save-group', title: 'Club', access: 'open' });
  await t.must({ action: 'add-group-member', group_id: grp.id, member_id: pm.member.id });
  // Before the switch the course and the community open for this member (so a 404 later is the switch, not a missing record).
  assert.equal((await visitor().get(J(P(pm.token, `/course/${pm.course.id}`)))).statusCode, 200);
  assert.equal((await visitor().get(J(P(pm.token, `/group/${grp.id}`)))).statusCode, 200);
  const saved = await areas(t, { app_courses: false, app_communities: false, app_appointments: true, favicon_url: 'https://example.com/fav.png', language: 'es-MX' });
  assert.equal(saved.statusCode, 200, saved.body);
  const s = await one('SELECT * FROM mem_settings WHERE project_id=?', [t.projectId]);
  assert.equal(Number(s.app_courses), 0);
  assert.equal(Number(s.app_communities), 0);
  assert.equal(Number(s.app_appointments), 1);
  // A request that sends only the language leaves the other areas as they are.
  await areas(t, { language: 'en' });
  const s2 = await one('SELECT app_courses, app_appointments, language FROM mem_settings WHERE project_id=?', [t.projectId]);
  assert.equal(Number(s2.app_courses), 0);
  assert.equal(Number(s2.app_appointments), 1);
  assert.equal(s2.language, 'en');
  const home = await visitor().get(J(P(pm.token)));
  assert.equal(home.statusCode, 200);
  const body = home.json();
  assert.deepEqual(body.apps, { courses: false, communities: false, appointments: true, billing: false });
  assert.deepEqual(body.courses, []);
  assert.deepEqual(body.groups.joinable.map((g) => g.id), [], 'no community list when communities are off');
  assert.equal((await visitor().get(J(P(pm.token, `/course/${pm.course.id}`)))).statusCode, 404);
  assert.equal((await visitor().get(J(P(pm.token, `/group/${grp.id}`)))).statusCode, 404);
  assert.equal((await visitor().get(P(pm.token, `/course/${pm.course.id}`))).statusCode, 404, 'the HTML page too');
});

test('appointments: the portal lists only the member\'s confirmed, upcoming appointments; a switched-off area answers as missing', async () => {
  const t = await tenant('owner-appt@example.com');
  const pm = await portalMember(t);
  const contactId = (await one('SELECT contact_id FROM mem_members WHERE id=?', [pm.member.id])).contact_id;
  await appointmentFor(t, contactId, { title: 'Roof walk' });
  await appointmentFor(t, contactId, { title: 'Cancelled visit', status: 'cancelled' });
  await appointmentFor(t, contactId, { title: 'Last spring', startMs: Date.now() - 30 * 86400000 });
  await areas(t, { app_appointments: false });
  assert.equal((await visitor().get(J(P(pm.token, '/appointments')))).statusCode, 404, 'off: missing');
  await areas(t, { app_appointments: true });
  const list = await visitor().get(J(P(pm.token, '/appointments')));
  assert.equal(list.statusCode, 200);
  assert.deepEqual(list.json().appointments.map((a) => a.title), ['Roof walk']);
  assert.match(list.json().appointments[0].when, /\d/, 'the time is formatted in the calendar time zone');
  const home = await visitor().get(J(P(pm.token)));
  assert.equal(home.json().appointments.length, 1);
  const html = await visitor().get(P(pm.token, '/appointments'));
  assert.match(html.body, /Roof walk/);
  assert.doesNotMatch(html.body, /Cancelled visit|Last spring/);
});

test('the portal page carries the browser icon and page language only while the flag is on', async () => {
  const t = await tenant('owner-brand@example.com');
  const pm = await portalMember(t);
  await areas(t, { favicon_url: 'https://example.com/fav.png', language: 'es-MX' });
  const on = await visitor().get(P(pm.token));
  assert.match(on.body, /<html lang="es-MX"/);
  assert.match(on.body, /rel="icon" href="https:\/\/example\.com\/fav\.png"/);
  config.crm.membersPortalW84 = false;
  const off = await visitor().get(P(pm.token));
  assert.match(off.body, /<html lang="en"/);
  assert.match(off.body, /rel="icon" href="\/share\/member\/[^"]+\/icon\.svg"/);
});

test('the areas, icon and language are validated: a bad link or a bad tag is refused and nothing is saved', async () => {
  const t = await tenant('owner-valid@example.com');
  assert.equal((await areas(t, { favicon_url: 'http://example.com/fav.png' })).statusCode, 400);
  assert.equal((await areas(t, { language: 'en US!' })).statusCode, 400);
  assert.equal((await areas(t, { language: '<script>' })).statusCode, 400);
  const s = await one('SELECT favicon_url, language FROM mem_settings WHERE project_id=?', [t.projectId]);
  assert.equal(s ? s.favicon_url : null, null);
  assert.equal(s ? s.language : null, null);
});

test('contact record: the panel lists the offers and communities; a staff grant from the contact page is the same grant the Members tab makes', async () => {
  const t = await tenant('owner-contact@example.com');
  const pm = await portalMember(t);
  const grp = await t.must({ action: 'save-group', title: 'Club', access: 'open' });
  const contactId = Number((await one('SELECT contact_id FROM mem_members WHERE id=?', [pm.member.id])).contact_id);
  const panel = await t.b.get(t.url('contacts', `&contact=${contactId}`));
  assert.equal(panel.statusCode, 200, panel.body);
  const mp = panel.json().extra.memberPortal;
  assert.ok(mp.member && mp.member.id === pm.member.id, 'the panel knows the portal member');
  assert.ok(mp.offers.some((o) => o.id === pm.offer.id));
  assert.ok(mp.groups.some((g) => g.id === grp.id));
  // A contact that is not a member yet: a grant makes the member on the spot.
  const fresh = await t.must({ action: 'add-member', name: 'Lee Learner', email: 'lee@example.com' });
  const offer2 = await t.must({ action: 'save-offer', title: 'Second offer' });
  const r = await t.act({ action: 'contact-grant-offer', contact_id: fresh.contact_id, offer_id: offer2.id });
  assert.equal(r.statusCode, 200, r.body);
  const access = await one("SELECT status FROM mem_access WHERE member_id=? AND offer_id=? AND workspace_id=? AND project_id=?", [fresh.id, offer2.id, t.workspaceId, t.projectId]);
  assert.equal(access?.status, 'active');
  const r2 = await t.act({ action: 'contact-add-group', contact_id: contactId, group_id: grp.id });
  assert.equal(r2.statusCode, 200, r2.body);
  const gm = await one('SELECT status FROM mem_group_members WHERE member_id=? AND group_id=? AND workspace_id=? AND project_id=?', [pm.member.id, grp.id, t.workspaceId, t.projectId]);
  assert.equal(gm?.status, 'active');
  // Off: the same actions are refused with no change.
  config.crm.membersPortalW84 = false;
  assert.equal((await t.act({ action: 'contact-add-group', contact_id: contactId, group_id: grp.id })).statusCode, 400, 'unknown with the flag off');
});

test('a viewer cannot grant from the contact page, save the areas or make a link; the owner can', async () => {
  const t = await tenant('owner-viewer@example.com');
  const pm = await portalMember(t);
  const contactId = (await one('SELECT contact_id FROM mem_members WHERE id=?', [pm.member.id])).contact_id;
  const v = await staffUser(t, 'viewer');
  const post = (payload) => v.b.post(t.url('memberships'), payload);
  const before1 = await one('SELECT COUNT(*) AS n FROM mem_access WHERE member_id=?', [pm.member.id]);
  const r1 = await post({ action: 'contact-grant-offer', contact_id: contactId, offer_id: pm.offer.id });
  assert.equal(r1.statusCode, 403, r1.body);
  assert.equal((await post({ action: 'save-portal-areas', app_courses: false })).statusCode, 403);
  assert.equal((await post({ action: 'contact-add-group', contact_id: contactId, group_id: 1 })).statusCode, 403);
  const after1 = await one('SELECT COUNT(*) AS n FROM mem_access WHERE member_id=?', [pm.member.id]);
  assert.equal(Number(after1.n), Number(before1.n), 'nothing granted');
  const s = await one('SELECT app_courses FROM mem_settings WHERE project_id=?', [t.projectId]);
  assert.ok(!s || Number(s.app_courses) === 1, 'areas unchanged');
  assert.equal((await t.act({ action: 'save-portal-areas', app_communities: false })).statusCode, 200, 'the owner is not refused');
});

test('tenants: another workspace or another project cannot grant from, read or change this contact or the areas', async () => {
  const a = await tenant('owner-iso-a@example.com');
  const pm = await portalMember(a);
  const contactId = (await one('SELECT contact_id FROM mem_members WHERE id=?', [pm.member.id])).contact_id;
  const b = await tenant('owner-iso-b@example.com');
  // Workspace B posts with workspace A's project: refused, and A's areas do not move.
  const cross = await b.b.post(`/crm/memberships?format=json&project=${a.projectId}`, { action: 'save-portal-areas', app_courses: false });
  assert.notEqual(cross.statusCode, 200, cross.body);
  const cross2 = await b.b.post(`/crm/memberships?format=json&project=${b.projectId}`, { action: 'contact-grant-offer', contact_id: contactId, offer_id: pm.offer.id });
  assert.equal(cross2.statusCode, 404, cross2.body);
  const cross3 = await b.b.get(`/crm/contacts?format=json&project=${a.projectId}&contact=${contactId}`);
  assert.ok(cross3.statusCode !== 200 || !cross3.json().extra?.memberPortal?.member, 'no panel across tenants');
  const s = await one('SELECT app_courses FROM mem_settings WHERE project_id=?', [a.projectId]);
  assert.ok(!s || Number(s.app_courses) === 1);
  // Same workspace, another project: the contact of project one is not a contact of project two.
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'second.example']);
  const inOther = await a.b.post(`/crm/memberships?format=json&project=${p2.insertId}`, { action: 'contact-grant-offer', contact_id: contactId, offer_id: pm.offer.id });
  assert.equal(inOther.statusCode, 404, inOther.body);
  const grantsOther = await one('SELECT COUNT(*) AS n FROM mem_access WHERE project_id=?', [p2.insertId]);
  assert.equal(Number(grantsOther.n), 0);
  const panelOther = await a.b.get(`/crm/contacts?format=json&project=${p2.insertId}&contact=${contactId}`);
  assert.ok(panelOther.statusCode !== 200 || !panelOther.json().extra?.memberPortal?.member, 'no panel for another project');
});

test('MCP: the settings read is listed; the admin-only write is not (API keys never have admin)', async () => {
  const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');
  const names = MCP_TOOLS.map((t) => t.name);
  assert.ok(names.includes('crm_membership_settings'));
  assert.equal(names.includes('crm_membership_portal_areas_save'), false);
  const read = toRestCall('crm_membership_settings', {});
  assert.equal(read.method, 'POST');
  assert.equal(read.body.params.tab, 'settings');
});

test('the staff pages render the new controls with the flag on, and not with it off', async () => {
  const t = await tenant('owner-html@example.com');
  const pm = await portalMember(t);
  const contactId = (await one('SELECT contact_id FROM mem_members WHERE id=?', [pm.member.id])).contact_id;
  const settings = (await t.b.get(`/crm/memberships?project=${t.projectId}&tab=settings`));
  assert.equal(settings.statusCode, 200, settings.body);
  assert.match(settings.body, /name="app_courses"/);
  assert.match(settings.body, /name="favicon_url"/);
  assert.match(settings.body, /name="language"/);
  const contact = await t.b.get(`/crm/contacts?project=${t.projectId}&contact=${contactId}`);
  assert.equal(contact.statusCode, 200, contact.body);
  assert.match(contact.body, /data-section="portal"/);
  assert.match(contact.body, /value="contact-grant-offer"/);
  config.crm.membersPortalW84 = false;
  const off = await t.b.get(`/crm/memberships?project=${t.projectId}&tab=settings`);
  assert.doesNotMatch(off.body, /name="app_courses"/);
  const offContact = await t.b.get(`/crm/contacts?project=${t.projectId}&contact=${contactId}`);
  assert.doesNotMatch(offContact.body, /value="contact-grant-offer"/);
});

test('contact-page grant and community add with the welcome email on and a grant workflow published: no message, no run, no event', async () => {
  const t = await tenant('owner-quiet@example.com');
  const grp = await t.must({ action: 'save-group', title: 'Quiet club', access: 'open' });
  await t.must({ action: 'save-settings', enabled: '1', portal_name: 'Quiet', link_days: '30', welcome_email: '1', welcome_subject: 'Hi {{name}}', welcome_body: 'Your link: {{login_link}}' });
  // A published workflow on the grant trigger and on the community trigger.
  for (const trigger of ['offer_access_granted', 'group_access_granted', 'new_signup']) {
    const w = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'create-workflow', name: `on ${trigger}` });
    const wid = w.json().result.id;
    const r = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'save-json', workflow_id: wid, revision: 1, definition: JSON.stringify({ trigger: { type: trigger, filters: {} }, steps: [{ id: 't', type: 'add_task', config: { title: `saw ${trigger}` } }] }) });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal((await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'publish', workflow_id: wid })).statusCode, 200);
  }
  // Control: the Members tab grant (not the contact page) does raise the welcome email and the event, so the check below means something.
  const control = await t.must({ action: 'add-member', name: 'Control Person', email: 'control@example.com' });
  const controlOffer = await t.must({ action: 'save-offer', title: 'Control offer' });
  await t.must({ action: 'grant-offer', member_id: control.id, offer_id: controlOffer.id });
  const controlEvents = await q('SELECT COUNT(*) AS n FROM crm_workflow_events WHERE project_id=?', [t.projectId]);
  assert.ok(Number(controlEvents[0].n) > 0, 'control: the Members tab grant raises an event');
  const controlMsgs = await q('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId]);
  assert.ok(Number(controlMsgs[0].n) > 0, 'control: the Members tab grant queues the welcome email');
  await q('DELETE FROM crm_messages WHERE workspace_id=?', [t.workspaceId]);
  await q('DELETE FROM crm_workflow_events WHERE project_id=?', [t.projectId]);
  // The contact page: a new contact granted an offer, and an existing contact added to the community.
  const fresh = await t.must({ action: 'add-member', name: 'Lee Learner', email: 'lee@example.com' });
  const offer = await t.must({ action: 'save-offer', title: 'Page offer' });
  const g1 = await t.act({ action: 'contact-grant-offer', contact_id: fresh.contact_id, offer_id: offer.id });
  assert.equal(g1.statusCode, 200, g1.body);
  const g2 = await t.act({ action: 'contact-add-group', contact_id: fresh.contact_id, group_id: grp.id });
  assert.equal(g2.statusCode, 200, g2.body);
  const access = await one('SELECT status FROM mem_access WHERE member_id=? AND offer_id=?', [fresh.id, offer.id]);
  assert.equal(access?.status, 'active', 'the grant happened');
  const gm = await one('SELECT status FROM mem_group_members WHERE member_id=? AND group_id=?', [fresh.id, grp.id]);
  assert.equal(gm?.status, 'active', 'the community add happened');
  for (let i = 0; i < 6; i++) { const tk = await tick({ budgetMs: 10000, limit: 50 }); if (!tk.ran) break; }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId])).n), 0, 'no message row (no welcome email)');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workspace_id=?', [t.workspaceId])).n), 0, 'no workflow run');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_events WHERE project_id=?', [t.projectId])).n), 0, 'no event');
});

test('flag off: the product keeps its pre-W8.4 shape: no portal section, no apps or appointments keys, no W8.4 settings or actions', async () => {
  const contactConfig = await import('../src/crm/contact-config.js');
  config.crm.membersPortalW84 = false;
  assert.equal(contactConfig.orderedSections({ detail_sections: ['portal', 'profile'] }).includes('portal'), false, 'no portal section in the page order');
  assert.equal(contactConfig.DETAIL_SECTIONS.filter((s) => contactConfig.sectionAllowed(s.key)).some((s) => s.key === 'portal'), false);
  const t = await tenant('owner-shape@example.com');
  const pm = await portalMember(t);
  const settings = (await t.b.get(t.url('memberships', '&tab=settings'))).json();
  assert.equal(settings.extra.w84, undefined, 'no w84 flag in the tab');
  for (const k of members.W84_KEYS) assert.equal(k in settings.extra.settings, false, `settings has no ${k}`);
  const home = (await visitor().get(J(P(pm.token)))).json();
  assert.equal('apps' in home, false, 'no apps key');
  assert.equal('appointments' in home, false, 'no appointments key');
  assert.deepEqual(home.courses.map((c) => c.id), [pm.course.id], 'courses as before');
  const save = await t.act({ action: 'save-portal-areas', app_courses: false });
  assert.equal(save.statusCode, 400, 'the W8.4 action is unknown with the flag off');
  assert.match(save.body, /Unknown action/);
  assert.equal((await t.act({ action: 'contact-grant-offer', contact_id: pm.member.contact_id, offer_id: pm.offer.id })).statusCode, 400);
  const panel = (await t.b.get(t.url('contacts', `&contact=${pm.member.contact_id}`))).json();
  assert.equal('memberPortal' in panel.extra, false, 'no contact panel key');
  assert.equal(await one('SELECT id FROM mem_settings WHERE project_id=?', [t.projectId]), null, 'nothing was written');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM mem_access WHERE member_id=? AND source='staff'", [pm.member.id])).n), 1, 'the grant from setup is the only one');
});

test('courses switch off: the offer request and the certificate PDF answer as missing, and work again when the switch is back on', async () => {
  const t = await tenant('owner-courseoff@example.com');
  const pm = await portalMember(t);
  const next = await t.must({ action: 'save-offer', title: 'Advanced course', course_ids: [] });
  const tpl = await t.must({ action: 'save-template', name: 'Plain', heading: 'Certificate of Completion', signer_name: 'Pat Example', signer_title: 'Director' });
  await t.must({ action: 'save-course', id: pm.course.id, title: 'Roof care basics', upsell_offer_id: next.id, certificate_template_id: tpl.id });
  await t.must({ action: 'issue-certificate', member_id: pm.member.id, course_id: pm.course.id });
  const credId = (await one("SELECT id FROM mem_credentials WHERE member_id=? AND kind='certificate'", [pm.member.id])).id;
  const v = visitor();
  const pdfUrl = P(pm.token, `/credential/${credId}/certificate.pdf`);
  const reqUrl = J(P(pm.token, `/offer/${next.id}/request`));
  assert.equal((await v.get(pdfUrl)).statusCode, 200, 'on: the PDF works');
  assert.equal((await v.post(reqUrl, {})).json().requested, true, 'on: the request works');
  await areas(t, { app_courses: false });
  assert.equal((await v.get(pdfUrl)).statusCode, 404, 'off: the PDF is missing');
  assert.equal((await v.post(reqUrl, {})).statusCode, 404, 'off: the request is missing');
  assert.deepEqual((await v.get(J(P(pm.token)))).json().credentials, [], 'off: no certificates on the home page');
  await areas(t, { app_courses: true });
  assert.equal((await v.get(pdfUrl)).statusCode, 200, 'back on: the PDF works again');
});
