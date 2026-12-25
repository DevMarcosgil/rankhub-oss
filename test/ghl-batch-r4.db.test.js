// test/ghl-batch-r4.db.test.js - GHL Batch R4 (W4.8 + W4.9) against MariaDB: app connections (sealed secret, masked list,
// workspace isolation, disconnect keeps the row), the public app hook /hooks/apps/<token> raising marketplace_app_trigger
// (event filters, contact match, handshakes, off = 404), the App connector workflow step (blocked while off, queued to the
// outbox and sent after commit through the fake http, the answer read back into a variable), and D-A3-108 changing a
// subscription's price through the FAKE processor. Every R4 flag defaults off; tests switch flags on by writing config.crm.
// Nothing leaves the machine: the connector http and the processor are fakes. Invented data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const ac = await import('../src/crm/app-connectors-r4.js');
const pay = await import('../src/crm/payments.js');
const catalog = await import('../src/crm/catalog.js');
const online = await import('../src/crm/online-pay.js');
const subs = await import('../src/crm/pay-subscriptions.js');
const proc = await import('../src/crm/processor/index.js');

const FLAGS = ['appConnectors', 'subChangePrice'];
const SECRET = ['fixture', 'pat', 'r4', 'zz9988'].join('-');
const realHttp = ac.adapters.http;
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; ac.adapters.http = realHttp; proc.useProcessorForTests(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); for (const f of FLAGS) config.crm[f] = false; ac.adapters.http = realHttp; proc.useProcessorForTests(null); });
const on = (...fs) => { for (const f of fs) config.crm[f] = true; };

let n = 0;
async function tenant() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `r4-${n}@example.com`, password: 'longenough123', workspaceName: `WS r4 ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `r4-${n}.example`]);
  return { workspaceId, projectId: p.insertId, userId, scope: { workspaceId, projectId: p.insertId, userId, role: 'owner' } };
}
async function contact(t, name, email) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, name, email ?? null, '']);
  return r.insertId;
}
const drain = async (rounds = 8) => { for (let i = 0; i < rounds; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } };
const wake = async () => { await q("UPDATE crm_workflow_runs SET next_run_at=NOW(3) WHERE status='waiting'"); await q("UPDATE jobs SET run_after=NOW() WHERE state='queued'"); };
async function publishFlow(t, name, trigger, steps, filters = {}) {
  const w = await wf.createWorkflow(t.scope, { name });
  await wf.saveDraft(t.scope, { workflow_id: w.id, definition: { trigger: { type: trigger, filters }, steps } });
  await wf.publish(t.scope, { workflow_id: w.id });
  return w.id;
}
const lastLog = (stepId) => one('SELECT outcome, detail FROM crm_workflow_step_log WHERE step_id=? ORDER BY id DESC LIMIT 1', [stepId]);

// ---------------------------------------------------------------------------------------------- connections
test('connections: off = refused; on = secret sealed, list masked, reconnect replaces, other workspace sees nothing, disconnect keeps the row', async () => {
  const t = await tenant(); const other = await tenant();
  await assert.rejects(ac.connectApp(t.scope, { app: 'asana', secret: SECRET }), (e) => e.statusCode === 403 && /CRM_APP_CONNECTORS/.test(e.message));
  on('appConnectors');
  await assert.rejects(ac.connectApp(t.scope, { app: 'nope', secret: SECRET }), /Unknown app/);
  await assert.rejects(ac.connectApp(t.scope, { app: 'asana', secret: '' }), /secret/i);
  await assert.rejects(ac.connectApp(t.scope, { app: 'basecamp', secret: SECRET }), /account_id/, 'a setting the app needs is required');
  const c1 = await ac.connectApp(t.scope, { app: 'asana', secret: SECRET });
  assert.equal(c1.mask, '••••9988'); assert.match(c1.hook_path, /^\/hooks\/apps\/[a-f0-9]{32}$/);
  const raw = await one('SELECT * FROM crm_app_connections WHERE id=?', [c1.id]);
  assert.ok(!JSON.stringify(raw).includes(SECRET), 'the secret is sealed at rest');
  let list = await ac.listConnections(t.scope);
  assert.equal(list.length, 1); assert.ok(!JSON.stringify(list).includes(SECRET), 'the list never carries the secret');
  const again = await ac.connectApp(t.scope, { app: 'asana', secret: `${SECRET}-new1` });
  assert.equal(again.id, c1.id, 'one connection per app per project'); assert.equal(again.mask, '••••new1');
  assert.equal((await ac.listConnections(other.scope)).length, 0);
  await assert.rejects(ac.disconnectApp(other.scope, { app: 'asana' }), (e) => e.statusCode === 404);
  await ac.disconnectApp(t.scope, { app: 'asana' });
  list = await ac.listConnections(t.scope);
  assert.equal(list.length, 1); assert.equal(list[0].active, 0, 'disconnect switches it off; nothing is deleted');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_app_connections WHERE workspace_id=?', [t.workspaceId])).n), 1);
});

// ---------------------------------------------------------------------------------------------- inbound app hook
test('app hook: an app event starts the workflow listening for that app and event, for the matched contact; off or disconnected = 404', async () => {
  const t = await tenant(); on('appConnectors');
  const cid = await contact(t, 'Pat Roof', 'pat@example.com');
  const conn = await ac.connectApp(t.scope, { app: 'calendly', secret: SECRET });
  const id = await publishFlow(t, 'Calendly booked', 'marketplace_app_trigger', [{ id: 'n', type: 'add_note', config: { body: 'Booked via {{trigger.app_key}}' } }], { app_key: 'calendly', event_key: 'invitee.created' });
  const post = (payload, path = conn.hook_path, headers = {}) => app.inject({ method: 'POST', url: path, payload, headers });
  let r = await post({ event: 'invitee.canceled', payload: { email: 'pat@example.com' } });
  assert.equal(r.statusCode, 200, r.body);
  r = await post({ event: 'invitee.created', payload: { email: 'PAT@example.com', name: 'Pat Roof' } });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().contact_id, cid);
  await drain();
  const runs = await q('SELECT * FROM crm_workflow_runs WHERE workflow_id=? AND workspace_id=?', [id, t.workspaceId]);
  assert.equal(runs.length, 1, 'only the matching event enrolls'); assert.equal(Number(runs[0].contact_id), cid);
  const row = await one('SELECT event_count FROM crm_app_connections WHERE id=?', [conn.id]);
  assert.equal(Number(row.event_count), 2);
  // nobody matched and create_contact off: acknowledged, nobody enrolled
  r = await post({ event: 'invitee.created', payload: { email: 'stranger@example.com' } });
  assert.equal(r.statusCode, 200); assert.equal(r.json().contact_id, null);
  assert.equal((await post({ event: 'x' }, '/hooks/apps/' + 'f'.repeat(32))).statusCode, 404);
  config.crm.appConnectors = false;
  assert.equal((await post({ event: 'invitee.created' })).statusCode, 404, 'flag off: the hook does not exist');
  on('appConnectors');
  await ac.disconnectApp(t.scope, { app: 'calendly' });
  assert.equal((await post({ event: 'invitee.created' })).statusCode, 404, 'disconnected: the hook does not exist');
});

test('app hook handshakes: Asana secret echoed and kept sealed; monday challenge echoed; create_contact makes the person', async () => {
  const t = await tenant(); on('appConnectors');
  const asana = await ac.connectApp(t.scope, { app: 'asana', secret: SECRET });
  const r = await app.inject({ method: 'POST', url: asana.hook_path, payload: {}, headers: { 'x-hook-secret': 'hook-secret-777' } });
  assert.equal(r.statusCode, 200); assert.equal(r.headers['x-hook-secret'], 'hook-secret-777');
  const row = await one('SELECT * FROM crm_app_connections WHERE id=?', [asana.id]);
  assert.ok(row.hook_secret && !String(row.hook_secret).includes('hook-secret-777'), 'kept sealed');
  const monday = await ac.connectApp(t.scope, { app: 'monday', secret: SECRET });
  const m = await app.inject({ method: 'POST', url: monday.hook_path, payload: { challenge: 'ch-1' } });
  assert.equal(m.statusCode, 200); assert.deepEqual(m.json(), { challenge: 'ch-1' });
  const hcp = await ac.connectApp(t.scope, { app: 'housecallpro', secret: SECRET, create_contact: '1' });
  const h = await app.inject({ method: 'POST', url: hcp.hook_path, payload: { event: 'customer.created', customer: { email: 'new@example.com', first_name: 'Nia' } } });
  assert.equal(h.statusCode, 200, h.body); assert.equal(h.json().contact_created, true);
  assert.ok(await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=?', [t.workspaceId, t.projectId, 'new@example.com']));
});

// ---------------------------------------------------------------------------------------------- workflow step
test('App connector step: blocked while off; no connection = skipped; on = queued after commit, sent with the secret only in the header', async () => {
  const t = await tenant(); const cid = await contact(t, 'Pat Roof', 'pat@example.com');
  const id = await publishFlow(t, 'To Asana', 'manual', [{ id: 'a', type: 'app_connector', config: { app: 'asana', action: 'create_task', inputs: 'project_gid=1201\nname=Call {{contact.name}}' } }]);
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(cid) }); await drain();
  let log = await lastLog('a'); assert.equal(log.outcome, 'blocked'); assert.match(log.detail, /CRM_APP_CONNECTORS/);
  on('appConnectors');
  const c2 = await contact(t, 'Two Roof', 'two@example.com');
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c2) }); await drain();
  log = await lastLog('a'); assert.equal(log.outcome, 'skipped'); assert.match(log.detail, /not connected/i);
  await ac.connectApp(t.scope, { app: 'asana', secret: SECRET });
  const calls = [];
  ac.adapters.http = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 201, json: async () => ({ data: { gid: '555' } }) }; };
  const c3 = await contact(t, 'Three Roof', 'three@example.com');
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c3) }); await drain();
  log = await lastLog('a'); assert.equal(log.outcome, 'ok', log.detail);
  assert.equal(calls.length, 1); assert.equal(calls[0].url, 'https://app.asana.com/api/1.0/tasks');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${SECRET}`);
  assert.deepEqual(JSON.parse(calls[0].init.body), { data: { name: 'Call Three Roof', projects: ['1201'] } }, 'merge fields filled in before the request is built');
  const ob = await one("SELECT * FROM crm_marketing_outbox WHERE workspace_id=? AND provider='apps' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.equal(ob.status, 'sent'); assert.ok(!ob.payload.includes(SECRET), 'the outbox row never holds the secret');
  // a vendor error is recorded as failed with the status, never the request
  ac.adapters.http = async () => ({ ok: false, status: 401, json: async () => ({ errors: [{ message: 'Not Authorized' }] }) });
  const c4 = await contact(t, 'Four Roof', 'four@example.com');
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c4) }); await drain();
  const bad = await one("SELECT * FROM crm_marketing_outbox WHERE workspace_id=? AND provider='apps' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.equal(bad.status, 'failed'); assert.match(bad.error, /401/); assert.ok(!bad.error.includes(SECRET));
  // another workspace's connection is never used
  const other = await tenant(); const oc = await contact(other, 'Oth Er', 'oth@example.com');
  const oid = await publishFlow(other, 'To Asana', 'manual', [{ id: 'o', type: 'app_connector', config: { app: 'asana', action: 'create_task', inputs: 'project_gid=1\nname=x' } }]);
  await wf.enrollManual(other.scope, { workflow_id: oid, contact_ids: String(oc) }); await drain();
  assert.match((await lastLog('o')).detail, /not connected/i);
});

test('App connector step with a variable: waits for the answer and saves the field (Calendly single-use link)', async () => {
  const t = await tenant(); on('appConnectors'); const cid = await contact(t, 'Pat Roof', 'pat@example.com');
  await ac.connectApp(t.scope, { app: 'calendly', secret: SECRET });
  ac.adapters.http = async () => ({ ok: true, status: 201, json: async () => ({ resource: { booking_url: 'https://calendly.com/d/abc-123', owner: 'x' } }) });
  const id = await publishFlow(t, 'Link', 'manual', [
    { id: 'l', type: 'app_connector', config: { app: 'calendly', action: 'single_use_link', inputs: 'event_type_uri=https://api.calendly.com/event_types/AAA', out: 'cal' } },
    { id: 'n', type: 'add_note', config: { body: 'Book here: {{var.cal}}' } },
  ]);
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(cid) });
  for (let i = 0; i < 4; i++) { await drain(); await wake(); }
  const note = await one('SELECT body FROM crm_notes WHERE contact_id=? AND workspace_id=?', [cid, t.workspaceId]);
  assert.ok(note, 'the run carried on after the answer came back');
  assert.equal(note.body, 'Book here: https://calendly.com/d/abc-123');
});

test('dry run (Test workflow) says what it would do and sends nothing', async () => {
  const t = await tenant(); on('appConnectors'); const cid = await contact(t, 'Pat Roof', 'pat@example.com');
  await ac.connectApp(t.scope, { app: 'todoist', secret: SECRET });
  let calls = 0; ac.adapters.http = async () => { calls++; return { ok: true, status: 200, json: async () => ({}) }; };
  const step = { id: 's', type: 'app_connector', config: { app: 'todoist', action: 'create_task', inputs: 'content=Call {{contact.name}}' } };
  const r = await ac.runAppStep({ all: q, get: one, run: q, after: () => {} }, t.scope, { id: 0, seq: 0, workspace_id: t.workspaceId, project_id: t.projectId, workflow_id: 0, contact_id: cid }, step, step.config, { id: cid, name: 'Pat Roof' }, { merge: async (s) => s.replace('{{contact.name}}', 'Pat Roof'), dry: true, next: '' });
  assert.equal(r.outcome, 'ok'); assert.match(r.detail, /Would send Create task to Todoist/);
  assert.equal(calls, 0); assert.equal((await q('SELECT 1 FROM crm_marketing_outbox WHERE workspace_id=?', [t.workspaceId])).length, 0);
});

// ---------------------------------------------------------------------------------------------- D-A3-108
const KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_');
const WHSEC = ['whsec', 'fixture', 'secret', 'value1'].join('_');
test('D-A3-108: change a subscription to another recurring price; off = refused; the processor is told first; other workspace refused', async () => {
  const t = await tenant();
  const f = proc.createFake(); proc.useProcessorForTests(f);
  await online.saveAccount(t.scope, { secret_key: KEY, webhook_secret: WHSEC, online_enabled: '1', methods: ['card'] });
  const prod = await pay.saveProduct(t.scope, { name: 'Roof care plan', price: '5.00', unit: 'month', taxable: '0' });
  const p1 = await catalog.savePrice(t.scope, { product_id: prod.id, label: 'Monthly', kind: 'recurring', amount: '25.00', interval_unit: 'month', interval_count: 1 });
  const prod2 = await pay.saveProduct(t.scope, { name: 'Roof care plus', price: '5.00', unit: 'month', taxable: '0' });
  const p2 = await catalog.savePrice(t.scope, { product_id: prod2.id, label: 'Plus', kind: 'recurring', amount: '40.00', interval_unit: 'month', interval_count: 1 });
  const once = await catalog.savePrice(t.scope, { product_id: prod2.id, label: 'Once', kind: 'one_time', amount: '99.00' });
  const c = (await crm.createContactTx(t.scope, { name: 'Pat', email: 'pat@example.com' })).id;
  const cust = await online.customerRefFor(f, t.scope, 'stripe', { id: c, name: 'Pat', email: 'pat@example.com' });
  const tok = (await one('SELECT hook_token FROM crm_pay_accounts WHERE project_id=?', [t.projectId])).hook_token;
  const d = f.webhook({ type: 'method.attached', customerRef: cust, method: { ref: 'pm_fake_visa', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2032 } });
  await online.handleWebhook(tok, d.body, d.signature);
  const s = await subs.createSubscription(t.scope, { contact_id: c, price_id: p1.id, request_key: randomUUID(), quantity: 1 });
  await assert.rejects(subs.modifySubscription(t.scope, { subscription_id: s.subscription_id, change: 'price', price_id: p2.id }), (e) => e.statusCode === 403 && /CRM_SUB_CHANGE_PRICE/.test(e.message));
  on('subChangePrice');
  await assert.rejects(subs.modifySubscription(t.scope, { subscription_id: s.subscription_id, change: 'price', price_id: once.id }), /not a recurring price/);
  const before = f.state.calls.length;
  const r = await subs.modifySubscription(t.scope, { subscription_id: s.subscription_id, change: 'price', price_id: p2.id, request_key: 'swap-1' });
  assert.equal(r.status, 'active'); assert.equal(r.price_id, Number(p2.id));
  const call = f.state.calls.slice(before).find((x) => x.kind === 'subscription_update');
  assert.equal(call.price.amount_cents, 4000); assert.match(call.price.name, /Roof care plus/);
  const row = await one('SELECT * FROM crm_pay_subscriptions WHERE id=?', [s.subscription_id]);
  assert.equal(Number(row.amount_cents), 4000); assert.equal(Number(row.price_id), Number(p2.id)); assert.equal(Number(row.product_id), Number(prod2.id));
  assert.match(row.description, /Roof care plus/);
  assert.ok(await one("SELECT id FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='subscription.price'", [t.workspaceId, t.projectId]), 'the change is in the activity log');
  // the same price again is a no-op without a processor call
  const n2 = f.state.calls.length;
  await subs.modifySubscription(t.scope, { subscription_id: s.subscription_id, change: 'price', price_id: p2.id });
  assert.equal(f.state.calls.length, n2, 'already on that price: nothing sent');
  const other = await tenant();
  await assert.rejects(subs.modifySubscription(other.scope, { subscription_id: s.subscription_id, change: 'price', price_id: p2.id }), (e) => e.statusCode === 404);
});

// ---------------------------------------------------------------------------------------------- the page
test('Automation > Admin: the App connectors panel exists only while the flag is on and never carries the secret', async () => {
  const t = await tenant();
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  let r = await b.get(`/crm/workflows?format=json&project=${t.projectId}&tab=admin`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().extra?.appConnectors, undefined, 'flag off: no key');
  on('appConnectors');
  const res = await b.post(`/crm/workflows?format=json&project=${t.projectId}`, { action: 'connect-app', app: 'todoist', secret: SECRET });
  assert.equal(res.statusCode, 200, res.body);
  r = await b.get(`/crm/workflows?format=json&project=${t.projectId}&tab=admin`);
  const x = r.json().extra.appConnectors;
  assert.equal(x.catalog.length, 18);
  assert.equal(x.connections.length, 1); assert.equal(x.connections[0].app_key, 'todoist'); assert.match(x.connections[0].hook_path, /^\/hooks\/apps\/[a-f0-9]{32}$/);
  assert.ok(!r.body.includes(SECRET), 'the secret never reaches the page');
  const html = await b.get(`/crm/workflows?project=${t.projectId}&tab=admin`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /App connectors/); assert.match(html.body, /connected ••••9988/); assert.ok(!html.body.includes(SECRET));
  const step = wf.catalogue ? JSON.stringify(wf.catalogue()) : '';
  assert.match(step, /app_connector/, 'the step is in the builder catalogue');
});
