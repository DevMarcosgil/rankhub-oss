// GHL parity W4.1 against the test database (CI): the database filters, User Replied, the company / record actions, the Shopify
// receiver, the unsubscribe links, the membership welcome email and the tracking-script triggers. Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const w41 = await import('../src/crm/workflow-w41.js');
const shop = await import('../src/crm/shopify.js');
const sites = await import('../src/crm/sites.js');
const ext = await import('../src/crm/ext-tracking.js');
const welcome = await import('../src/memberships/welcome.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.shopifyEnabled = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const act = (tool, payload) => b.post(`/crm/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const contact = (name, email2, extra = {}) => tx((db) => createContact(db, scope, { name, email: email2, ...extra }));
  return { workspaceId, userId, projectId, scope, act, must, contact };
}
async function publish(a, name, trigger, filters = {}) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  const r = await a.act('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: trigger, filters }, steps: [{ id: 't', type: 'add_task', config: { title: 'Follow up' } }] }) });
  assert.equal(r.statusCode, 200, r.body);
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  return w;
}
const events = (a, type) => q('SELECT * FROM crm_workflow_events WHERE workspace_id=? AND event_type=? ORDER BY id', [a.workspaceId, type]);
const payloadOf = (e) => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload);

test('database filters: tags and in-workflow, scoped to the workspace', async () => {
  const a = await tenant('w41-filters@example.com'); const b = await tenant('w41-filters-b@example.com');
  const c = await a.contact('Ann Lee', 'ann.lee@rankhub-fixtures.com');
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [a.workspaceId, c.id, 'vip']);
  const run = (workspaceId, projectId, workflowId, status) => q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status) VALUES (?,?,?,?,?,?,?,'{}',?)", [workspaceId, projectId, workflowId, 1, c.id, `k:${workflowId}:${status}:${workspaceId}`, 'manual', status]);
  const ev = { contact_id: c.id, event_type: 'contact_created', actor: 'system' };
  const check = (filters) => tx((db) => w41.dbFilters(db, a.scope, ev, {}, filters));
  assert.equal(await check({ has_tag: 'vip' }), true);
  assert.equal(await check({ has_tag: 'gold|vip' }), true);
  assert.equal(await check({ has_tag: 'gold' }), false);
  assert.equal(await check({ not_has_tag: 'gold' }), true);
  assert.equal(await check({ not_has_tag: 'vip' }), false);
  assert.equal(await check({ in_workflow: '77' }), false);
  assert.equal(await check({ not_in_workflow: '77' }), true);
  await run(a.workspaceId, a.projectId, 77, 'waiting');
  assert.equal(await check({ in_workflow: '77' }), true, 'a waiting run counts as being in the workflow');
  assert.equal(await check({ in_workflow: '12|77' }), true);
  assert.equal(await check({ not_in_workflow: '77' }), false);
  await q("UPDATE crm_workflow_runs SET status='done' WHERE workflow_id=77");
  assert.equal(await check({ in_workflow: '77' }), false, 'a finished run does not');
  await run(b.workspaceId, b.projectId, 88, 'active');
  assert.equal(await check({ in_workflow: '88' }), false, 'a run of another workspace never counts');
  assert.equal(await check({ modified_by: 'user' }), false);
  assert.equal(await tx((db) => w41.dbFilters(db, a.scope, { ...ev, actor: 'user:5' }, {}, { modified_by: 'user:5' })), true);
  assert.equal(await check({}), true, 'no database filter, no reads');
});

test('appointment filters: event type and scenario read the calendar and the contact\'s own history', async () => {
  const a = await tenant('w41-appt@example.com'); const b = await tenant('w41-appt-b@example.com');
  const c = await a.contact('Ann Lee', 'ann.lee@rankhub-fixtures.com');
  const mkCal = (t, name) => q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, calendar_type, timezone, availability, booking_secret) VALUES (?,?,?,?,'service','America/New_York','{}',?)", [t.workspaceId, t.projectId, crypto.randomBytes(16).toString('hex'), name, 'b'.repeat(64)]);
  const cal = await mkCal(a, 'Inspections'); const calB = await mkCal(b, 'Other');
  const appt = (id) => ({ appointment_id: id, calendar_id: cal.insertId });
  const mk = async (status) => (await q("INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, status, request_key, payload_hash, manage_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", [a.workspaceId, a.projectId, cal.insertId, c.id, 'Visit', Date.now() + 1e8, Date.now() + 1e8 + 36e5, Date.now() + 1e8, Date.now() + 1e8 + 36e5, status, crypto.randomUUID(), 'p'.repeat(64), 'x'.repeat(64)])).insertId;
  const first = await mk('cancelled'); const second = await mk('confirmed');
  const chk = (type, payload, filters) => tx((db) => w41.dbFilters(db, a.scope, { contact_id: c.id, event_type: type, actor: 'system' }, payload, filters));
  assert.equal(await chk('appointment_booked', appt(second), { event_type: 'service' }), true);
  assert.equal(await chk('appointment_booked', appt(second), { event_type: 'personal|round_robin' }), false);
  assert.equal(await chk('appointment_booked', appt(second), { scenario: 'rebooked' }), true, 'the contact had a cancelled booking on this calendar before');
  assert.equal(await chk('appointment_booked', appt(second), { scenario: 'new' }), false);
  assert.equal(await chk('appointment_booked', appt(first), { scenario: 'new' }), true, 'the first booking was a new one');
  assert.equal(await chk('appointment_status', { ...appt(second), status: 'rescheduled' }, { scenario: 'rescheduled' }), true);
  assert.equal(await chk('appointment_status', { ...appt(second), status: 'cancelled' }, { scenario: 'cancelled' }), true);
  assert.equal(await chk('appointment_status', { appointment_id: second, calendar_id: calB.insertId }, { event_type: 'service' }), false, 'a calendar of another workspace is not found');
});

test('user replied: a released staff reply raises the trigger once, in its own workspace only', async () => {
  const a = await tenant('w41-reply@example.com'); const b = await tenant('w41-reply-b@example.com');
  const wa = await publish(a, 'user replied', 'user_replied', { channel: 'sms' });
  await publish(b, 'foreign', 'user_replied');
  const c = await a.contact('Ann Lee', 'ann.lee@rankhub-fixtures.com');
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [a.workspaceId, a.projectId, c.id]);
  const m = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status) VALUES (?,?,?,'sms','outbound','+15025550123','Thanks, see you Monday','sent')", [a.workspaceId, a.projectId, conv.insertId]);
  assert.equal(await w41.emitUserReplied(a.scope, m.insertId), true);
  const evs = await events(a, 'user_replied');
  assert.equal(evs.length, 1); const p = payloadOf(evs[0]);
  assert.equal(p.channel, 'sms'); assert.equal(p.user_id, String(a.userId)); assert.match(p.body, /see you Monday/);
  assert.equal(Number(evs[0].contact_id), Number(c.id));
  assert.equal((await events(b, 'user_replied')).length, 0, 'another workspace sees nothing');
  assert.equal(await w41.emitUserReplied(b.scope, m.insertId), false, 'another workspace cannot raise it for this message');
  assert.ok(wa.id);
});

test('company and record actions: a task and an email for a company, a link between contact and company', async () => {
  const a = await tenant('w41-actions@example.com'); const b = await tenant('w41-actions-b@example.com');
  const co = await q("INSERT INTO crm_companies (workspace_id, project_id, name) VALUES (?,?,'Acme Roofing')", [a.workspaceId, a.projectId]);
  const coB = await q("INSERT INTO crm_companies (workspace_id, project_id, name) VALUES (?,?,'Acme Roofing')", [b.workspaceId, b.projectId]);
  const person = await a.contact('Ann Lee', 'ann.lee@rankhub-fixtures.com');
  await q('UPDATE crm_contacts SET company_id=? WHERE id=? AND workspace_id=?', [co.insertId, person.id, a.workspaceId]);
  const loose = await a.contact('Bo Park', 'bo.park@rankhub-fixtures.com');
  const run = (extra) => ({ id: 1, workspace_id: a.workspaceId, project_id: a.projectId, workflow_id: 1, contact_id: null, company_id: co.insertId, record_id: null, ...extra });
  const mergeText = async (t) => String(t);
  const step = (type, config) => ({ id: 's', type, config });
  const go = (r, type, config, dry = false) => tx((db) => w41.runW41Step(db, a.scope, r, step(type, config), config, null, { mergeText, dry, next: 'n' }));
  // task: held by the company's first contact, shown on the company panel
  let r = await go(run(), 'record_add_task', { title: 'Call the owner', due_in_days: '2' });
  assert.equal(r.outcome, 'ok', r.detail);
  const t = await one('SELECT * FROM crm_tasks WHERE workspace_id=? AND title=?', [a.workspaceId, 'Call the owner']);
  assert.equal(Number(t.contact_id), Number(person.id));
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_activity_links WHERE workspace_id=? AND kind='task' AND target_kind='company' AND target_id=? AND activity_id=?", [a.workspaceId, co.insertId, t.id])).n), 1);
  r = await go(run(), 'record_add_task', { title: 'Dry' }, true); assert.equal(r.outcome, 'ok'); assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_tasks WHERE title='Dry'")).n), 0, 'a test run writes nothing');
  r = await go(run({ company_id: coB.insertId }), 'record_add_task', { title: 'Cross tenant' });
  assert.equal(r.outcome, 'skipped', 'a company of another workspace has no contact here'); assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_tasks WHERE title='Cross tenant'")).n), 0);
  // email: never sent here; with Outbound email off it is a blocked draft in the contact's conversation
  r = await go(run(), 'record_send_email', { subject: 'Hello Acme', body: 'Hi, a quick note.' });
  assert.equal(r.outcome, 'blocked', r.detail); assert.match(r.detail, /not sent/);
  const msg = await one("SELECT * FROM crm_messages WHERE workspace_id=? AND subject='Hello Acme'", [a.workspaceId]);
  assert.equal(msg.status, 'blocked'); assert.equal(msg.direction, 'outbound');
  // consent: an opted-out contact gets nothing
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'revoked',1,'test')", [person.id, a.workspaceId, a.projectId, 'ann.lee@rankhub-fixtures.com']);
  r = await go(run(), 'record_send_email', { subject: 'Second', body: 'Hi again' });
  assert.equal(r.outcome, 'skipped'); assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_messages WHERE subject='Second'")).n), 0);
  // link and unlink a contact and a company
  const link = (cfg, who) => tx((db) => w41.runW41Step(db, a.scope, run({ company_id: null, contact_id: who.id }), step('associate_contact_company', cfg), cfg, who, { mergeText, dry: false, next: 'n' }));
  r = await link({ mode: 'add', company: 'name', name: 'Acme Roofing' }, loose); assert.equal(r.outcome, 'ok', r.detail);
  assert.equal(Number((await one('SELECT company_id FROM crm_contacts WHERE id=?', [loose.id])).company_id), Number(co.insertId));
  r = await link({ mode: 'add', company: 'name', name: 'No Such Co' }, loose); assert.equal(r.outcome, 'skipped');
  r = await link({ mode: 'add', company: 'name', name: 'Built Fresh', create_if_missing: 'yes' }, loose); assert.equal(r.outcome, 'ok');
  assert.equal((await one("SELECT c.name FROM crm_companies c JOIN crm_contacts k ON k.company_id=c.id WHERE k.id=?", [loose.id])).name, 'Built Fresh');
  r = await link({ mode: 'remove', company: 'name', name: 'Built Fresh' }, loose); assert.equal(r.outcome, 'ok');
  assert.equal((await one('SELECT company_id FROM crm_contacts WHERE id=?', [loose.id])).company_id, null);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_companies WHERE workspace_id=? AND name='Built Fresh'", [b.workspaceId])).n), 0, 'nothing was made in another workspace');
});

function order(id, extra = {}) { return { id, name: `#${id}`, total_price: '149.50', currency: 'USD', email: 'buyer.one@example.com', customer: { first_name: 'Buyer', last_name: 'One' }, line_items: [{ title: 'Gutter guard' }], ...extra }; }
const sign = (secret, raw) => crypto.createHmac('sha256', secret).update(raw).digest('base64');

test('shopify: signed order raises the trigger once; wrong signature, shop, token, replay and a closed flag do not', async () => {
  const a = await tenant('w41-shop@example.com'); const b = await tenant('w41-shop-b@example.com');
  config.crm.shopifyEnabled = true;
  const secret = 'shpss_test_signing_secret';
  const conn = await shop.connectStore(a.scope, { shop_domain: 'https://Gutter-Shop.myshopify.com/admin', secret });
  assert.match(conn.webhook_url, /\/hooks\/shopify\/[a-f0-9]{32}$/); assert.equal(conn.shop_domain, 'gutter-shop.myshopify.com');
  const token = conn.webhook_url.split('/').pop();
  const stored = await one('SELECT * FROM crm_shopify_stores WHERE token=?', [token]);
  assert.ok(!String(stored.secret_sealed).includes(secret), 'the signing secret is sealed at rest');
  assert.deepEqual(Object.keys((await shop.listStores(a.scope))[0]).includes('secret_sealed'), false, 'the list never returns the secret');
  await assert.rejects(() => shop.connectStore(a.scope, { shop_domain: 'evil.example.com', secret }), /myshopify\.com/);
  await assert.rejects(() => shop.connectStore(a.scope, { shop_domain: 'gutter-shop.myshopify.com', secret }), /already connected/);
  const wf = await publish(a, 'shopify order', 'shopify_order_placed', { total_cents_min: '10000' });
  await publish(b, 'foreign shopify', 'shopify_order_placed');
  const hdr = (raw, over = {}) => ({ 'x-shopify-hmac-sha256': sign(secret, raw), 'x-shopify-topic': 'orders/create', 'x-shopify-shop-domain': 'gutter-shop.myshopify.com', 'x-shopify-webhook-id': 'wh-1', ...over });
  const raw = Buffer.from(JSON.stringify(order(1001)));
  let r = await shop.receive(token, raw, hdr(raw, { 'x-shopify-hmac-sha256': 'AAAA' })); assert.equal(r.status, 401);
  r = await shop.receive(token, raw, hdr(raw, { 'x-shopify-hmac-sha256': sign('another secret', raw) })); assert.equal(r.status, 401);
  r = await shop.receive(token, raw, hdr(raw, { 'x-shopify-shop-domain': 'other.myshopify.com' })); assert.equal(r.status, 400);
  r = await shop.receive(token, raw, hdr(raw, { 'x-shopify-webhook-id': '' })); assert.equal(r.status, 400);
  r = await shop.receive(token, raw, hdr(raw, { 'x-shopify-topic': 'orders/paid' })); assert.equal(r.status, 200); assert.equal(r.body.ignored, 'topic');
  r = await shop.receive('f'.repeat(32), raw, hdr(raw)); assert.equal(r.status, 404);
  assert.equal((await events(a, 'shopify_order_placed')).length, 0, 'nothing was raised by the refused requests');
  r = await shop.receive(token, raw, hdr(raw)); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.contact_created, true);
  const ev = await events(a, 'shopify_order_placed'); assert.equal(ev.length, 1);
  const p = payloadOf(ev[0]); assert.equal(p.total_cents, 14950); assert.equal(p.items, 'Gutter guard'); assert.equal(p.order_number, '#1001');
  assert.equal((await one('SELECT source FROM crm_contacts WHERE email=? AND workspace_id=?', ['buyer.one@example.com', a.workspaceId])).source, 'shopify');
  r = await shop.receive(token, raw, hdr(raw)); assert.equal(r.status, 200); assert.equal(r.body.duplicate, true, 'the same webhook id is a replay');
  assert.equal((await events(a, 'shopify_order_placed')).length, 1, 'a replay raises nothing');
  const raw2 = Buffer.from(JSON.stringify(order(1002)));
  r = await shop.receive(token, raw2, hdr(raw2, { 'x-shopify-webhook-id': 'wh-2' })); assert.equal(r.status, 200);
  assert.equal((await events(a, 'shopify_order_placed')).length, 2, 'a new order is a new event');
  assert.equal((await events(b, 'shopify_order_placed')).length, 0, 'another workspace sees nothing');
  assert.equal(Number((await one('SELECT received_count FROM crm_shopify_stores WHERE token=?', [token])).received_count), 2);
  config.crm.shopifyEnabled = false;
  r = await shop.receive(token, raw, hdr(raw, { 'x-shopify-webhook-id': 'wh-3' })); assert.equal(r.status, 404, 'closed flag: the receiver does not exist');
  assert.ok(wf.id);
  await assert.rejects(() => shop.disconnectStore(b.scope, { id: conn.id }), /not found/i, 'another workspace cannot disconnect it');
});

test('shopify route: public path, raw body signature, closed by default', async () => {
  const a = await tenant('w41-shop-route@example.com');
  const secret = 'shpss_route_secret_value';
  const conn = await shop.connectStore(a.scope, { shop_domain: 'route-shop.myshopify.com', secret });
  const url = new URL(conn.webhook_url).pathname;
  const raw = JSON.stringify(order(2001));
  const post = (body, headers) => app.inject({ method: 'POST', url, payload: body, headers: { 'content-type': 'application/json', ...headers } });
  const good = { 'x-shopify-hmac-sha256': sign(secret, Buffer.from(raw)), 'x-shopify-topic': 'orders/create', 'x-shopify-shop-domain': 'route-shop.myshopify.com', 'x-shopify-webhook-id': 'r-1' };
  config.crm.shopifyEnabled = false;
  assert.equal((await post(raw, good)).statusCode, 404, 'off by default');
  config.crm.shopifyEnabled = true;
  assert.equal((await post(raw, { ...good, 'x-shopify-hmac-sha256': 'bad' })).statusCode, 401);
  assert.equal((await post(raw, good)).statusCode, 200, 'a signed post works with no session and no CSRF cookie');
  assert.ok([302, 401, 403, 404].includes((await app.inject({ method: 'POST', url: '/hooks/shopify/not-a-token', payload: raw, headers: { 'content-type': 'application/json' } })).statusCode), 'a malformed token is not a public path');
  config.crm.shopifyEnabled = false;
});

test('unsubscribe links: a click with the contact key switches that channel off, and only for that contact', async () => {
  const a = await tenant('w41-unsub@example.com'); const b = await tenant('w41-unsub-b@example.com');
  const c = await a.contact('Ann Lee', 'ann.lee@rankhub-fixtures.com', { phone: '+15025550123' }); const other = await a.contact('Bo Park', 'bo.park@rankhub-fixtures.com', { phone: '+15025550999' });
  const made = await sites.makeUnsubscribeLinks(a.scope, { target_url: 'https://example.com/bye' });
  assert.equal(made.made, 6);
  assert.equal((await sites.makeUnsubscribeLinks(a.scope, { target_url: 'https://example.com/bye' })).made, 0, 'making them again keeps the live ones');
  const link = (ch) => made.links.find((l) => l.channel === ch);
  const flag = (id, ch) => one('SELECT suppressed, status FROM crm_consent WHERE contact_id=? AND channel=?', [id, ch]);
  await sites.clickLink(link('sms').code, sites.contactKey(link('sms').code, c.id), 'visitor-1');
  assert.equal(Number((await flag(c.id, 'sms')).suppressed), 1);
  assert.equal(await flag(c.id, 'email'), null, 'only the named channel');
  assert.equal(await flag(other.id, 'sms'), null, 'only the contact who clicked');
  await sites.clickLink(link('sms').code, '', 'visitor-2');
  await sites.clickLink(link('email').code, `${other.id}.${'0'.repeat(20)}`, 'visitor-3');
  assert.equal(await flag(other.id, 'email'), null, 'a forged contact key does nothing');
  await sites.clickLink(link('all').code, sites.contactKey(link('all').code, c.id), 'visitor-4');
  for (const ch of ['sms', 'email', 'whatsapp', 'gmb', 'facebook']) assert.equal(Number((await flag(c.id, ch)).suppressed), 1, ch);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_consent WHERE workspace_id=?", [b.workspaceId])).n), 0);
  const cb = await b.contact('Cy Ng', 'cy.ng@rankhub-fixtures.com');
  await sites.clickLink(link('email').code, sites.contactKey(link('email').code, cb.id), 'visitor-5');
  assert.equal(await flag(cb.id, 'email'), null, 'a contact of another project cannot be reached through this link');
});

test('membership welcome: a sign-in link, never a password; a draft while Outbound email is off; revoked when the contact opted out', async () => {
  const a = await tenant('w41-welcome@example.com');
  const c = await a.contact('Ann Lee', 'ann.lee@rankhub-fixtures.com');
  const mem = await q("INSERT INTO mem_members (workspace_id, project_id, contact_id, display_name, email) VALUES (?,?,?,?,?)", [a.workspaceId, a.projectId, c.id, 'Ann Lee', 'ann.lee@rankhub-fixtures.com']);
  const member = { id: mem.insertId, contact_id: c.id, display_name: 'Ann Lee' };
  const st = { welcome_email: 1, link_days: 30, portal_name: 'Roof Club', welcome_subject: null, welcome_body: null };
  assert.equal((await tx((db) => welcome.sendWelcome(db, a.scope, member, { ...st, welcome_email: 0 }))).sent, false, 'off by default');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM mem_member_links WHERE workspace_id=?', [a.workspaceId])).n), 0, 'off makes no link');
  const r = await tx((db) => welcome.sendWelcome(db, a.scope, member, st));
  assert.equal(r.drafted, true, JSON.stringify(r));
  const m = await one("SELECT * FROM crm_messages WHERE workspace_id=? AND channel='email' AND direction='outbound'", [a.workspaceId]);
  assert.equal(m.status, 'blocked'); assert.match(m.subject, /Welcome to Roof Club/);
  const token = /\/share\/member\/([a-f0-9]{32})/.exec(m.body)?.[1];
  assert.ok(token, 'the email carries the personal link');
  assert.ok(!/password\s*[:=]/i.test(m.body), 'no password in the email');
  const link = await one('SELECT * FROM mem_member_links WHERE workspace_id=? AND member_id=?', [a.workspaceId, member.id]);
  assert.notEqual(link.token_hash, token, 'only the hash is stored');
  const days = (new Date(link.expires_at).getTime() - Date.now()) / 86400000;
  assert.ok(days > 6 && days <= 7.01, `welcome link lives 7 days, not ${days}`);
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'revoked',1,'test')", [c.id, a.workspaceId, a.projectId, 'ann.lee@rankhub-fixtures.com']);
  const r2 = await tx((db) => welcome.sendWelcome(db, a.scope, member, st));
  assert.equal(r2.sent, false); assert.match(r2.reason, /opted out/);
  const live = await q('SELECT * FROM mem_member_links WHERE workspace_id=? AND member_id=? AND revoked_at IS NULL', [a.workspaceId, member.id]);
  assert.equal(live.length, 1, 'the link made for an opted-out contact is revoked');
});

test('tracking script: a browser tied to a contact by a form raises page view, video and named-event triggers; an anonymous one raises nothing', async () => {
  const a = await tenant('w41-track@example.com'); const b = await tenant('w41-track-b@example.com');
  const t = await ext.turnOn(a.scope); const tb = await ext.turnOn(b.scope);
  await publish(a, 'page view', 'funnel_website_pageview', { url_contains: '/roofing' });
  await publish(a, 'video', 'video_tracking', { percent_min: '50' });
  await publish(a, 'named', 'external_tracking_event', { event_name: 'quote_click' });
  await publish(b, 'foreign view', 'funnel_website_pageview');
  const vid = 'ab12cd34ef56ab12cd34ef56';
  const hit = (token, body) => ext.recordHit(token, 'https://site.example', body);
  assert.equal((await hit(t.token, { kind: 'pageview', page: 'https://site.example/roofing', vid })).status, 200);
  assert.equal((await events(a, 'funnel_website_pageview')).length, 0, 'the browser is not known yet');
  assert.equal((await hit(t.token, { kind: 'form', page: 'https://site.example/contact', vid, fields: { name: 'Ann Lee', email: 'ann.lee@rankhub-fixtures.com' } })).status, 200);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_ext_visitors WHERE project_id=? AND vid=?', [a.projectId, vid])).n), 1);
  const vid2 = 'ff12cd34ef56ab12cd34ef99';
  await hit(t.token, { kind: 'form', page: 'https://site.example/contact', vid: vid2, fields: { name: 'Not Ann', email: 'ann.lee@rankhub-fixtures.com' } });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_ext_visitors WHERE project_id=? AND vid=?', [a.projectId, vid2])).n), 0, 'an existing email never ties another browser');
  await hit(t.token, { kind: 'pageview', page: 'https://site.example/roofing?utm_source=fb', vid });
  await hit(t.token, { kind: 'pageview', page: 'https://site.example/about', vid });
  const pv = await events(a, 'funnel_website_pageview'); assert.equal(pv.length, 2, 'both views raise; the workflow filter picks /roofing');
  assert.equal(payloadOf(pv[0]).utm_source, 'fb');
  await hit(t.token, { kind: 'video', page: 'https://site.example/roofing', vid, video: 'intro', title: 'Intro', percent: 75 });
  await hit(t.token, { kind: 'event', page: 'https://site.example/roofing', vid, name: 'quote_click', value: '1' });
  assert.equal((await events(a, 'video_tracking')).length, 1); assert.equal((await events(a, 'external_tracking_event')).length, 1);
  const anon = await hit(t.token, { kind: 'event', page: 'https://site.example/roofing', name: 'quote_click' });
  assert.equal(anon.status, 200); assert.equal((await events(a, 'external_tracking_event')).length, 1, 'an anonymous browser raises nothing');
  // the same browser id on another project's script is a different, unknown browser
  await hit(tb.token, { kind: 'pageview', page: 'https://site.example/roofing', vid });
  assert.equal((await events(b, 'funnel_website_pageview')).length, 0, 'ids are per project');
  assert.equal((await hit(t.token, { kind: 'video', page: 'https://site.example/roofing', vid, video: 'x', percent: 999 })).status, 200, 'a bad percent is dropped, not an error');
  assert.equal((await events(a, 'video_tracking')).length, 1);
});

test('task reminder: the reminder time arriving raises the trigger for the task\'s contact, once per reminder time', async () => {
  const a = await tenant('w41-taskrem@example.com'); const b = await tenant('w41-taskrem-b@example.com');
  await publish(a, 'reminder', 'task_reminder'); await publish(b, 'foreign reminder', 'task_reminder');
  const c = await a.contact('Ann Lee', 'ann.lee@rankhub-fixtures.com');
  const t = await q("INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, reminder_at) VALUES (?,?,?,?,NOW(),NOW())", [a.workspaceId, a.projectId, c.id, 'Send the quote']);
  const row = await one('SELECT * FROM crm_tasks WHERE id=?', [t.insertId]);
  assert.equal(await w41.emitTaskReminder(row), true);
  const evs = await events(a, 'task_reminder'); assert.equal(evs.length, 1);
  assert.equal(payloadOf(evs[0]).title, 'Send the quote'); assert.equal(Number(evs[0].contact_id), Number(c.id));
  assert.equal((await events(b, 'task_reminder')).length, 0, 'another workspace sees nothing');
});

test('messaging error (SMS): a carrier failure report raises the trigger with the carrier\'s error code', async () => {
  const a = await tenant('w41-smserr@example.com'); const b = await tenant('w41-smserr-b@example.com');
  await publish(a, 'sms error', 'messaging_error_sms', { error_code: '30008' }); await publish(b, 'foreign sms error', 'messaging_error_sms');
  const c = await a.contact('Ann Lee', 'ann.lee@rankhub-fixtures.com', { phone: '+15025550123' });
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [a.workspaceId, a.projectId, c.id]);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, provider_message_id) VALUES (?,?,?,'sms','outbound','+15025550123','Your quote is ready','sent','SM-w41-1')", [a.workspaceId, a.projectId, conv.insertId]);
  const { messageStatus } = await import('../src/crm/phone/messages.js');
  const number = { workspace_id: a.workspaceId, project_id: a.projectId };
  const r = await messageStatus(number, { MessageSid: 'SM-w41-1', MessageStatus: 'failed', ErrorCode: '30008' });
  assert.equal(r.status, 200);
  const evs = await events(a, 'messaging_error_sms'); assert.equal(evs.length, 1);
  assert.equal(payloadOf(evs[0]).error_code, '30008'); assert.equal(Number(evs[0].contact_id), Number(c.id));
  await messageStatus(number, { MessageSid: 'SM-w41-1', MessageStatus: 'failed', ErrorCode: '30008' });
  assert.equal((await events(a, 'messaging_error_sms')).length, 1, 'the same carrier report twice raises once');
  await messageStatus(number, { MessageSid: 'SM-w41-1', MessageStatus: 'delivered' });
  assert.equal((await events(a, 'messaging_error_sms')).length, 1, 'a delivered report is not an error');
  assert.equal((await events(b, 'messaging_error_sms')).length, 0, 'another workspace sees nothing');
});
