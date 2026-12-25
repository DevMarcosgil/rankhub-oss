// test/field.requests-laneb.test.js: GHL parity lane B, Jobs > Requests (D-A2-135) and the public request page (D-A2-048) with
// CRM_FIELD_REQUESTS and CRM_FIELD_REQUEST_PAGE on (set before the app loads, as the menu and the route are built at start).
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/field.requests-laneb.test.js. Fixture data only (example.com).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.fieldRequests = true;
config.crm.fieldRequestPage = true;
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.fieldRequests = false; config.crm.fieldRequestPage = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.fieldRequests = true; config.crm.fieldRequestPage = true; await resetTables(); });

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  const read = async (extra = '') => { const r = await b.get(`/field/requests?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { b, act, must, read };
}
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { id: u.insertId, ...client(u.insertId, t.workspaceId, t.projectId) };
}
const anon = () => createBrowser(app);
// A logged-out visitor: GET the page (sets the CSRF cookie), then POST the form as a browser does (url-encoded) with the token the page carries.
async function visit(token, form) {
  const v = anon();
  const page = await v.get(`/jr/${token}`);
  const csrf = /name="_csrf" value="([^"]+)"/.exec(page.body)?.[1];
  const key = /name="request_key" value="([^"]+)"/.exec(page.body)?.[1];
  const post = (extra = {}) => v.post(`/jr/${token}`, new URLSearchParams({ _csrf: csrf, request_key: key, ...form, ...extra }).toString(), { 'content-type': 'application/x-www-form-urlencoded' });
  return { page, post };
}

test('the menu has Requests after the Job Board; a role without jobs.edit is refused', async () => {
  const t = await tenant();
  const html = await t.b.get(`/field/requests?project=${t.projectId}`);
  assert.equal(html.statusCode, 200, html.body.slice(0, 2000));
  assert.match(html.body, /Add a request/);
  const viewer = await member(t, 'viewer@example.com', ['jobs.view']);
  const r = await viewer.b.get(`/field/requests?format=json&project=${t.projectId}`);
  assert.equal(r.statusCode, 403);
  assert.equal((await viewer.act('requests', { action: 'add-request', name: 'Nope', phone: '8595550100' })).statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_requests')).n), 0);
});

test('staff add a request, make it a job (customer matched or created), and the request records the job', async () => {
  const t = await tenant();
  const key = crypto.randomUUID();
  const added = await t.must('requests', { action: 'add-request', name: 'Ann Tester', phone: '859-555-0100', email: 'ann@example.com', address: '1 Test Ln', service: 'Roof inspection', details: 'Leak by the chimney', request_key: key });
  const again = await t.must('requests', { action: 'add-request', name: 'Ann Tester', phone: '859-555-0100', email: 'ann@example.com', request_key: key });
  assert.equal(again.id, added.id, 'the same form key stores one request');
  let list = await t.read();
  assert.equal(list.extra.rows.length, 1);
  assert.equal(list.extra.rows[0].source, 'staff');

  const done = await t.must('requests', { action: 'convert', request_id: added.id });
  const job = await one('SELECT j.*, c.email FROM field_jobs j JOIN crm_contacts c ON c.id=j.contact_id WHERE j.id=?', [done.job_id]);
  assert.equal(job.workspace_id, t.workspaceId);
  assert.equal(job.address, '1 Test Ln');
  assert.equal(job.email, 'ann@example.com');
  assert.match(job.description, /Service: Roof inspection\nLeak by the chimney/);
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='new_job' AND said LIKE ?", [job.id, `%request #${added.id}%`]));
  const twice = await t.must('requests', { action: 'convert', request_id: added.id });
  assert.equal(twice.job_id, done.job_id, 'converting again returns the same job');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=?', [t.projectId])).n), 1);
  list = await t.read('&status=converted');
  assert.equal(list.extra.rows[0].job_id, done.job_id);
  assert.equal(list.extra.rows[0].job_code, job.job_code);
  assert.equal((await t.read()).kpis[0].value, 0);
});

test('archive needs one of the project reasons; an archived request opens again; reasons are the owner\'s list', async () => {
  const t = await tenant();
  const r = await t.must('requests', { action: 'add-request', name: 'Bo Tester', email: 'bo@example.com' });
  assert.equal((await t.act('requests', { action: 'archive', request_id: r.id, reason: 'Invented' })).statusCode, 400);
  await t.must('requests', { action: 'archive', request_id: r.id, reason: 'Duplicate request', note: 'Same as last week' });
  const row = await one('SELECT * FROM field_requests WHERE id=?', [r.id]);
  assert.equal(row.status, 'archived'); assert.equal(row.archive_reason, 'Duplicate request'); assert.equal(row.archive_note, 'Same as last week');
  assert.equal((await t.act('requests', { action: 'convert', request_id: r.id })).statusCode, 409, 'an archived request is not made into a job');
  await t.must('requests', { action: 'reopen', request_id: r.id });
  const reopened = await one('SELECT status, archive_reason FROM field_requests WHERE id=?', [r.id]);
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.archive_reason, 'Duplicate request', 'opening again keeps the earlier reason on the row');

  await t.must('requests', { action: 'save-reasons', archive_reasons: 'Too far away\nNot a roof job' });
  const list = await t.read();
  assert.deepEqual(list.extra.reasons, ['Too far away', 'Not a roof job']);
  assert.equal((await t.act('requests', { action: 'archive', request_id: r.id, reason: 'Duplicate request' })).statusCode, 400, 'a reason taken off the list is no longer offered');
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.edit']);
  assert.equal((await crew.act('requests', { action: 'save-reasons', archive_reasons: 'Mine' })).statusCode, 403, 'only admin edits the reasons');
  await crew.must('requests', { action: 'archive', request_id: r.id, reason: 'Too far away' });
});

test('another workspace cannot see, convert or archive a request', async () => {
  const a = await tenant('a@example.com'); const b = await tenant('b@example.com');
  const r = await a.must('requests', { action: 'add-request', name: 'Cy Tester', phone: '8595550123' });
  assert.equal((await b.read()).extra.rows.length, 0);
  assert.equal((await b.act('requests', { action: 'convert', request_id: r.id })).statusCode, 404);
  assert.equal((await b.act('requests', { action: 'archive', request_id: r.id, reason: 'Spam' })).statusCode, 404);
  assert.equal((await one('SELECT status FROM field_requests WHERE id=?', [r.id])).status, 'open');
});

test('request page: off until saved on; a visitor sends a request once; honeypot stores nothing; visitor text is escaped', async () => {
  const t = await tenant();
  const saved = await t.must('requests', { action: 'save-page', page_on: '0', heading: 'Book a roof inspection', services: 'Roof inspection\nGutter repair', section_address: '1', order_address: '1', section_service: '1', order_service: '2', section_details: '1', order_details: '3', section_times: '0' });
  const token = saved.path.split('/').pop();
  assert.equal((await anon().get(`/jr/${token}`)).statusCode, 404, 'a page switched off is not shown');
  await t.must('requests', { action: 'save-page', page_on: '1', accent: '#aa3300' });
  const { page, post } = await visit(token, { name: 'Dee <b>Visitor</b>', email: 'dee@example.com', address: '5 Hill St', service: 'Roof inspection', details: '<script>alert(1)</script>' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Book a roof inspection/);
  assert.match(page.body, /--accent:#aa3300/);
  assert.doesNotMatch(page.body, /Sign in/, 'a customer page carries no RankHub sign-in');
  const sent = await post();
  assert.equal(sent.statusCode, 200, sent.body);
  assert.match(sent.body, /Your request is in/);
  assert.equal((await post()).statusCode, 200);
  const rows = await q('SELECT * FROM field_requests WHERE project_id=?', [t.projectId]);
  assert.equal(rows.length, 1, 'the same form key stores one request');
  assert.equal(rows[0].source, 'page'); assert.equal(rows[0].workspace_id, t.workspaceId);
  const bad = await post({ request_key: crypto.randomUUID(), service: 'Free roof' });
  assert.equal(bad.statusCode, 400); assert.match(bad.body, /listed services/);
  const bot = await post({ request_key: crypto.randomUUID(), website: 'http://spam.example' });
  assert.equal(bot.statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_requests')).n), 1, 'a honeypot post stores nothing');
  const html = (await t.b.get(`/field/requests?project=${t.projectId}`)).body;
  assert.ok(html.includes('Dee &lt;b&gt;Visitor&lt;/b&gt;'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  const alert = await one("SELECT * FROM crm_notifications WHERE workspace_id=? AND kind='lead_new'", [t.workspaceId]);
  assert.equal(alert, null, 'new-lead alerts stay off until a person turns them on');
});

test('request page: an unknown or malformed token is 404; a POST without the page CSRF token is refused', async () => {
  const t = await tenant();
  assert.equal((await anon().get(`/jr/${'a'.repeat(32)}`)).statusCode, 404);
  const saved = await t.must('requests', { action: 'save-page', page_on: '1' });
  const token = saved.path.split('/').pop();
  const r = await app.inject({ method: 'POST', url: `/jr/${token}`, payload: { name: 'No Token', email: 'x@example.com', request_key: crypto.randomUUID() } });
  assert.equal(r.statusCode, 403, 'a cross-site post carries no CSRF token');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_requests')).n), 0);
  const crew = await member(t, 'crew2@example.com', ['jobs.view', 'jobs.edit']);
  assert.equal((await crew.act('requests', { action: 'save-page', heading: 'Mine' })).statusCode, 403, 'only admin edits the page');
});

test('a role limited to its own jobs or contacts cannot read or work the queue (it holds every customer\'s details)', async () => {
  const t = await tenant();
  const r = await t.must('requests', { action: 'add-request', name: 'Secret Customer', phone: '859-555-0199', address: '9 Private Rd' });
  for (const [email, restriction] of [['jobs-only@example.com', 'jobs.assigned_only'], ['crm-only@example.com', 'crm.assigned_only']]) {
    const lead = await member(t, email, ['jobs.view', 'jobs.edit', restriction]);
    const page = await lead.b.get(`/field/requests?format=json&project=${t.projectId}`);
    assert.equal(page.statusCode, 403, `${restriction}: ${page.body.slice(0, 200)}`);
    assert.ok(!page.body.includes('Secret Customer') && !page.body.includes('859-555-0199'));
    assert.equal((await lead.b.get(`/field/requests?format=json&project=${t.projectId}&status=converted`)).statusCode, 403);
    for (const action of [{ action: 'convert', request_id: r.id }, { action: 'archive', request_id: r.id, reason: 'Spam' }, { action: 'add-request', name: 'Nope', phone: '8595550100' }]) {
      assert.equal((await lead.act('requests', action)).statusCode, 403, `${restriction} ${action.action}`);
    }
  }
  assert.equal((await one('SELECT status FROM field_requests WHERE id=?', [r.id])).status, 'open');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_requests')).n), 1);
  const crew = await member(t, 'crew-plain@example.com', ['jobs.view', 'jobs.edit']);
  assert.equal((await crew.b.get(`/field/requests?format=json&project=${t.projectId}`)).statusCode, 200, 'a role without a restriction still works the queue');
});

test('Make a job never attaches a request to another customer by name alone, keeps the phone, and guards archived contacts', async () => {
  const t = await tenant();
  const old = (await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, source) VALUES (?,?,?,?,?,'manual')", [t.workspaceId, t.projectId, 'Mike Johnson', 'mike.old@example.com', '859-555-0001'])).insertId;
  const phoneOnly = await t.must('requests', { action: 'add-request', name: 'Mike Johnson', phone: '859-555-0777' });
  const list = await t.read();
  const card = list.extra.rows.find((x) => x.id === phoneOnly.id);
  assert.deepEqual(card.matches.map((m) => [m.id, m.why]), [[Number(old), 'same name']], 'the same name is offered, never chosen for staff');
  const done = await t.must('requests', { action: 'convert', request_id: phoneOnly.id });
  const job = await one('SELECT contact_id, description FROM field_jobs WHERE id=?', [done.job_id]);
  assert.notEqual(Number(job.contact_id), Number(old), 'a name alone does not pick the old Mike Johnson');
  const made = await one('SELECT name, phone FROM crm_contacts WHERE id=?', [job.contact_id]);
  assert.deepEqual([made.name, made.phone], ['Mike Johnson', '859-555-0777'], 'the request\'s phone is on the new contact');
  assert.match(job.description, /Phone: 859-555-0777/, 'and on the job, so the crew can reach whoever asked');

  const byPhone = await t.must('requests', { action: 'add-request', name: 'M. Johnson', phone: '(859) 555-0001' });
  const d2 = await t.must('requests', { action: 'convert', request_id: byPhone.id });
  assert.equal(Number((await one('SELECT contact_id FROM field_jobs WHERE id=?', [d2.job_id])).contact_id), Number(old), 'the one contact with that phone number is the customer');

  const picked = await t.must('requests', { action: 'add-request', name: 'Mike J', phone: '859-555-0888' });
  const d3 = await t.must('requests', { action: 'convert', request_id: picked.id, contact_id: String(old) });
  assert.equal(Number((await one('SELECT contact_id FROM field_jobs WHERE id=?', [d3.job_id])).contact_id), Number(old), 'staff can pick the contact');

  const arch = (await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email, source, archived_at) VALUES (?,?,?,?,'manual',NOW())", [t.workspaceId, t.projectId, 'Ret Urning', 'back@example.com'])).insertId;
  const again = await t.must('requests', { action: 'add-request', name: 'Ret Urning', email: 'back@example.com' });
  const row = (await t.read()).extra.rows.find((x) => x.id === again.id);
  assert.deepEqual(row.matches.map((m) => [m.id, m.archived]), [[Number(arch), true]], 'the archived contact is shown, so staff see why');
  const blocked = await t.act('requests', { action: 'convert', request_id: again.id });
  assert.equal(blocked.statusCode, 409); assert.match(blocked.json().error || blocked.body, /archived\. Restore them on Contacts/);
  assert.equal((await t.act('requests', { action: 'convert', request_id: again.id, contact_id: String(arch) })).statusCode, 409, 'an archived contact cannot be picked either');
  assert.equal((await one('SELECT status FROM field_requests WHERE id=?', [again.id])).status, 'open');
  const html = (await t.b.get(`/field/requests?project=${t.projectId}`)).body;
  assert.match(html, /name="contact_id" data-customer/);
});

test('the page editor can clear the accent colour', async () => {
  const t = await tenant();
  await t.must('requests', { action: 'save-page', page_on: '1', accent: '#aa3300' });
  assert.equal((await one('SELECT accent FROM field_request_settings WHERE project_id=?', [t.projectId])).accent, '#aa3300');
  await t.must('requests', { action: 'save-page', page_on: '1', accent: '#aa3300', no_accent: ['0', '1'] });
  assert.equal((await one('SELECT accent FROM field_request_settings WHERE project_id=?', [t.projectId])).accent, null);
});
