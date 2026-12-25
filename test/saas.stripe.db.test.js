import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';
import { signPayload } from '../src/crm/processor/signature.js';

const originalFetch = globalThis.fetch;
const secret = 'whsec_' + 'fixture'.repeat(5);
Object.assign(process.env, {
  BILLING_STRIPE_ENABLED: '1', BILLING_STRIPE_WEBHOOK_SECRET: secret,
  BILLING_STRIPE_SECRET_KEY: ['sk', 'test', 'localfixture'].join('_'),
  BILLING_STRIPE_PRO_PRICE: 'price_Pro', BILLING_STRIPE_AGENCY_PRICE: 'price_Agency',
  BILLING_EMAIL_ENABLED: '1', SMTP_HOST: '',
});
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { appsFor } = await import('../src/entitlements.js');
const reception = await import('../src/field/receptionist.js');

let app;
const calls = [];
const customers = new Map();
const sessions = new Map();
const subs = new Map();
const price = (id) => ({ id, active: true, currency: 'usd', unit_amount: id === 'price_Pro' ? 4900 : 14900, recurring: { interval: 'month', interval_count: 1 } });
let redirectTo = 'https://billing.stripe.com/p/session/test';
async function fakeStripe(url, opts) {
  assert.equal(new URL(url).origin, 'https://api.stripe.com');
  const path = new URL(url).pathname.slice(3);
  const form = Object.fromEntries(new URLSearchParams(opts.body));
  const key = opts.headers['Idempotency-Key'];
  if (opts.method === 'POST') assert.ok(key);
  calls.push({ path, form, key });
  const respond = (data) => Response.json({ livemode: false, ...data });
  if (path === '/customers') {
    if (!customers.has(key)) customers.set(key, { id: 'cus_' + (customers.size + 1) });
    return respond(customers.get(key));
  }
  if (path.startsWith('/prices/')) return respond(price(path.split('/').pop()));
  if (path === '/checkout/sessions') {
    const id = 'cs_test_' + (sessions.size + 1);
    const metadata = {};
    for (const [k, value] of Object.entries(form)) {
      const match = k.match(/^subscription_data\[metadata\]\[(\w+)\]$/);
      if (match) metadata[match[1]] = value;
      if (k.startsWith('metadata[')) metadata[k.slice(9,-1)] = value;
    }
    sessions.set(id, { id, mode: form.mode, ...(form.mode==='payment' ? { currency:'usd', amount_total:Number(form['line_items[0][price_data][unit_amount]']) } : {}), customer: form.customer, metadata, status: 'open', url: 'https://checkout.stripe.com/c/pay/' + id });
    return respond(sessions.get(id));
  }
  if (path.startsWith('/checkout/sessions/')) {
    const session = sessions.get(path.split('/')[3]);
    if (path.endsWith('/expire')) session.status = 'expired';
    return respond(session);
  }
  if (path.startsWith('/subscriptions/')) return respond(subs.get(path.split('/').pop()));
  if (path === '/billing_portal/sessions') return respond({ url: redirectTo });
  throw new Error('Unexpected path ' + path);
}

before(async () => {
  globalThis.fetch = fakeStripe;
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
});
after(async () => { globalThis.fetch = originalFetch; await app?.close(); await closePool(); });

async function tenant(name, plan = 'free') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan, email: name + '@example.com', password: 'localtestonly', workspaceName: name });
  const cookie = 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { workspaceId, userId, cookie, b: createBrowser(app, { cookie }) };
}
const purchase = (b, plan = 'pro') => b.post('/billing/checkout', { plan, workspaceId: -1, price: 'price_other', returnUrl: 'https://evil.example' });
function activate(location) {
  const s = sessions.get(location.split('/').pop());
  s.status = 'complete';
  const sub = { id: 'sub_' + s.id, customer: s.customer, metadata: s.metadata, status: 'active', current_period_end: 1850000000,
    latest_invoice: { id: 'in_1', status: 'paid', paid: true }, items: { data: [{ price: price('price_Pro'), quantity: 1 }] } };
  s.subscription = sub.id; subs.set(sub.id, sub);
  return sub;
}
const event = (sub, id, type = 'customer.subscription.updated') => ({
  id: 'evt_' + id, created: Math.floor(Date.now() / 1000) - 30, livemode: false, type,
  data: { object: type.startsWith('invoice.') ? { id: sub.latest_invoice.id, customer: sub.customer, subscription: sub.id } : structuredClone(sub) },
});
function deliver(e, { signed = true, timestamp } = {}) {
  const payload = JSON.stringify(e, null, 2);
  return app.inject({ method: 'POST', url: '/api/stripe/webhook', payload,
    headers: { 'content-type': 'application/json', 'stripe-signature': signPayload(signed ? payload : '{}', secret, timestamp) } });
}

test('checkout is an owner-only browser action, requires CSRF, and takes no prices or redirect targets from input', async () => {
  const { b, cookie, userId } = await tenant('boundary');
  const before = calls.length;
  const page = await b.get('/billing');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /action="\/billing\/checkout"/);
  assert.equal(calls.length, before, 'GET never contacts Stripe');
  assert.equal((await app.inject({ method: 'POST', url: '/billing/checkout', headers: { cookie }, payload: { plan: 'pro' } })).statusCode, 403);
  assert.equal((await b.post('/billing/checkout', { plan: 'pro' }, { 'user-agent': 'RankHubApp/3' })).statusCode, 403);
  assert.equal((await purchase(b, 'internal')).statusCode, 400);
  assert.equal((await purchase(b, 'constructor')).statusCode, 400);
  assert.equal((await purchase((await tenant('internal', 'internal')).b)).statusCode, 403);
  assert.equal((await b.post('/billing/portal', { customer: 'cus_bogus' })).statusCode, 409);
  await q("UPDATE users SET role='admin' WHERE id=?", [userId]);
  assert.equal((await purchase(b)).statusCode, 403);
  assert.equal(calls.length, before);
});

test('a pending checkout resumes safely and only verified Stripe state grants or withdraws the plan bundle', async () => {
  const { b, workspaceId, userId } = await tenant('pay');
  const other = await tenant('other');
  const { insertId: projectId } = await q("INSERT INTO projects(workspace_id, name, domain) VALUES (?, 'First', 'first.example')", [workspaceId]);
  const scope = { workspaceId, projectId, userId };
  await reception.saveSettings(scope, { business_name: 'First', greeting: 'Welcome' });
  await reception.startTrial(scope);
  const before = sessions.size;
  const [first, second] = await Promise.all([purchase(b), purchase(b)]);
  assert.equal(first.statusCode, 303);
  assert.equal(second.headers.location, first.headers.location);
  assert.equal(sessions.size, before + 1);
  assert.equal((await purchase(b, 'agency')).statusCode, 409);
  const form = calls.findLast(c => c.path === '/checkout/sessions').form;
  assert.equal(form['line_items[0][price]'], 'price_Pro');
  assert.equal(form['line_items[0][quantity]'], '1');
  assert.equal(form.mode, 'subscription');
  assert.equal(new URL(form.success_url).origin, 'http://localhost:3000');
  assert.equal((await b.get('/billing?checkout=success')).statusCode, 200);
  assert.deepEqual([...(await appsFor(workspaceId))], ['seo']);
  const sub = activate(first.headers.location);
  const paid = event(sub,'paid','invoice.paid');
  const n = calls.length;
  assert.equal((await deliver(paid, { signed: false })).statusCode, 400);
  assert.equal((await deliver(paid, { timestamp: 1 })).statusCode, 400);
  assert.equal((await deliver({ ...paid, livemode: true })).statusCode, 400);
  assert.equal(calls.length, n);
  sub.latest_invoice.status = 'open'; sub.latest_invoice.paid = false;
  await deliver(event(sub,'pending'));
  assert.deepEqual([...(await appsFor(workspaceId))], ['seo']);
  sub.latest_invoice.status = 'paid'; sub.latest_invoice.paid = true;
  const results = await Promise.all([deliver(paid), deliver(paid)]);
  assert.deepEqual(results.map(r => r.statusCode), [200, 200]);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM billing_events WHERE event_id='evt_paid'")).n), 1);
  assert.deepEqual([...(await appsFor(workspaceId))].sort(), ['crm', 'field', 'seo']);
  assert.equal((await reception.receptionistStatus(scope)).plan.status, 'active');
  assert.deepEqual([...(await appsFor(other.workspaceId))], ['seo']);
  assert.equal((await purchase(b)).statusCode, 409);
  const portal = await b.post('/billing/portal', { customer: 'cus_other' });
  assert.equal(portal.headers.location, redirectTo);
  assert.equal(calls.at(-1).form.customer, sub.customer);
  redirectTo = 'https://billing.stripe.com.evil.example';
  assert.equal((await b.post('/billing/portal')).statusCode, 502);
  redirectTo = 'https://billing.stripe.com/p/session/test';
  sub.status = 'past_due'; sub.latest_invoice = { status: 'open', id: 'in_2' };
  const failed = event(sub,'failed','invoice.payment_failed');
  failed.created = paid.created; // different events in one second are common
  assert.equal((await deliver(failed)).statusCode, 200);
  assert.deepEqual([...(await appsFor(workspaceId))], ['seo']);
  assert.match((await b.get('/billing')).body, /Payment needs attention/);
  assert.equal((await reception.receptionistStatus(scope)).plan.status, 'past_due');
  await deliver(paid);
  assert.deepEqual([...(await appsFor(workspaceId))], ['seo']);
  sub.status = 'active'; sub.latest_invoice.status = 'paid'; sub.latest_invoice.paid = true;
  await deliver(event(sub,'recovered','invoice.paid'));
  assert.deepEqual([...(await appsFor(workspaceId))].sort(), ['crm', 'field', 'seo']);
  assert.equal((await reception.receptionistStatus(scope)).plan.status, 'active');
  sub.items.data[0].price = price('price_Agency');
  await deliver(event(sub, 'upgrade'));
  assert.equal((await one('SELECT plan FROM workspaces WHERE id=?', [workspaceId])).plan, 'agency');
  sub.status = 'canceled';
  await deliver(event(sub, 'canceled','customer.subscription.deleted'));
  assert.deepEqual([...(await appsFor(workspaceId))], ['seo']);
  assert.equal((await purchase(b)).statusCode, 303);
});

test('unknown customers, cross-workspace metadata and unrecognized products cannot grant access', async () => {
  const from = await tenant('bind');
  const to = await tenant('target');
  const sub = activate((await purchase(from.b)).headers.location);
  const metadata = { ...sub.metadata };
  sub.metadata.workspace_id = String(to.workspaceId);
  await deliver(event(sub,'mapped'));
  sub.metadata = metadata;
  sub.items.data[0].price = price('price_Other');
  await deliver(event(sub,'wrongprice'));
  sub.customer = 'cus_other';
  await deliver(event(sub,'unbound'));
  assert.deepEqual([...(await appsFor(from.workspaceId))], ['seo']);
  assert.deepEqual([...(await appsFor(to.workspaceId))], ['seo']);
});

test('one trial per project, and manually marking active cannot bypass the plan', async () => {
  const { workspaceId, userId } = await tenant('trial');
  const { insertId: projectId } = await q("INSERT INTO projects(workspace_id, name, domain) VALUES (?, 'Trial', 'trial.example')", [workspaceId]);
  const scope = { workspaceId, projectId, userId };
  await reception.saveSettings(scope, { business_name: 'Trial', greeting: 'Hello' });
  await reception.startTrial(scope);
  await q('UPDATE field_receptionist_settings SET trial_ends_at=NOW() - INTERVAL 1 DAY WHERE workspace_id=? AND project_id=?',[workspaceId,projectId]);
  await assert.rejects(reception.startTrial(scope), { statusCode: 409 });
  await assert.rejects(reception.setPlanStatus(scope,'active'), { statusCode: 403 });
});

test('billing notices re-check live status and verified owner, then reserve delivery once before SMTP', async () => {
  const { runBillingNotice } = await import('../src/jobs/billing-notice.js');
  const { b, userId, workspaceId } = await tenant('notify');
  const sub = activate((await purchase(b)).headers.location);
  await deliver(event(sub, 'notice1'));
  sub.status = 'past_due';
  const failed = event(sub, 'notice2');
  await deliver(failed);
  await deliver(failed);
  const jobs = await q("SELECT * FROM jobs WHERE type='billing_notice' AND workspace_id=?", [workspaceId]);
  assert.equal(jobs.length, 1);
  const job = await claimNotice(workspaceId, 'failed');
  const sent = [];
  const mail = async msg => { sent.push(msg); return { sent: true }; };
  await runBillingNotice(job, mail);
  assert.equal(sent.length, 0);
  await q('UPDATE users SET email_verified_at=NOW() WHERE id=? AND workspace_id=?',[userId,workspaceId]);
  await Promise.all([runBillingNotice(job, mail), runBillingNotice(job, mail)]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'notify@example.com');
  assert.match(sent[0].text, /\/billing/);
  sub.status = 'active';
  await deliver(event(sub, 'notice3'));
  await runBillingNotice(job, mail);
  assert.equal(sent.length, 1);
});

test('disabling Stripe denies writes, and closing an unpaid checkout allows changing plans', async () => {
  const { b } = await tenant('close');
  const pending = await purchase(b);
  assert.equal(pending.statusCode, 303);
  const close = await b.post('/billing/checkout/close');
  assert.equal(close.statusCode, 303);
  assert.equal(sessions.get(pending.headers.location.split('/').pop()).status, 'expired');
  assert.equal((await purchase(b, 'agency')).statusCode, 303);
  const n = calls.length;
  try {
    process.env.BILLING_STRIPE_ENABLED = '0';
    assert.equal((await purchase(b)).statusCode, 503);
    assert.equal((await b.post('/billing/portal')).statusCode, 503);
    assert.doesNotMatch((await b.get('/billing')).body, /action="\/billing\/checkout"/);
    assert.equal(calls.length, n);
  } finally { process.env.BILLING_STRIPE_ENABLED = '1'; }
});

test('agency usage is payable only by the linked customer, with exact cents, then settled once by an authenticated completion', async () => {
  const { chargeLedger, recordUsage, settleFromWallet } = await import('../src/agency/rebilling.js');
  const { configureRebilling } = await import('../src/stripe-billing.js');
  const agency = await tenant('agency1','agency');
  const client = await tenant('agencyclient');
  const other = await tenant('unrelated');
  const id = agency.workspaceId;
  await q('UPDATE workspaces SET is_agency=1 WHERE id=?', [id]);
  await q('UPDATE workspaces SET parent_workspace_id=? WHERE id=?', [id, client.workspaceId]);
  const signup = { id };
  const actor = { id: agency.userId };
  const period = '2026-04';
  process.env.BILLING_STRIPE_CONNECT_ACCOUNTS = JSON.stringify({ [id]: 'acct_Demo' });
  configureRebilling();
  await recordUsage(id, { subWorkspaceId: client.workspaceId, category: 'sms', period, costCents: 790, sourceRef: 'usage1' });
  const n = calls.length;
  const result = await chargeLedger(signup, actor, period);
  assert.equal(result.requested, 1);
  assert.equal(result.charged, 0);
  assert.equal(calls.length, n, 'agency cannot charge a workspace card');
  const ledger = () => one('SELECT * FROM rebill_ledger WHERE workspace_id=? AND sub_workspace_id=?', [id, client.workspaceId]);
  const row = await ledger();
  assert.equal(row.status, 'requested');
  assert.equal((await settleFromWallet(signup, actor, client.workspaceId, period)).settled, 0);
  assert.match((await client.b.get('/billing')).body, /7\.90/);
  const body = { line: row.id, amount: 1, destination: 'acct_Other' };
  assert.equal((await other.b.post('/billing/usage', body)).statusCode, 404);
  const result1 = await client.b.post('/billing/usage', body);
  assert.equal(result1.statusCode, 303);
  assert.equal(calls.at(-1).form.mode, 'payment');
  assert.equal(calls.at(-1).form['line_items[0][price_data][unit_amount]'], '790');
  assert.equal(calls.at(-1).form['payment_intent_data[transfer_data][destination]'], 'acct_Demo');
  const session = sessions.get(result1.headers.location.split('/').pop());
  Object.assign(session, { status: 'complete', payment_status: 'paid', amount_total: 1, currency: 'usd', payment_intent: 'pi_Demo' });
  const completed = event(session, 'agency_pay', 'checkout.session.completed');
  await deliver(completed);
  assert.equal((await ledger()).status,'requested');
  session.amount_total = 790;
  const paid = event(session, 'agency_paid','checkout.session.completed');
  await deliver(paid);
  await deliver(paid);
  assert.equal((await ledger()).status,'charged');
  assert.equal((await ledger()).provider_ref, 'pi_Demo');
  assert.equal((await client.b.post('/billing/usage', body)).statusCode, 404);
  assert.deepEqual([...(await appsFor(client.workspaceId))], ['seo']);
});

test('overage review uses only completed usage, deducts included units and never mixes clients or charges through the sync', async () => {
  const { saveRule, syncOverage } = await import('../src/agency/rebilling.js');
  const { workspaceId: id } = await tenant('parent','agency');
  const { workspaceId: sub } = await tenant('child');
  const { workspaceId: other } = await tenant('otherChild');
  await q('UPDATE workspaces SET parent_workspace_id=? WHERE id=?', [id,sub]);
  const { insertId: project } = await q("INSERT INTO projects(workspace_id, name, domain) VALUES (?, 'Usage', 'units.example')", [sub]);
  const run = (category, included = 1) => syncOverage(id, { subWorkspaceId: sub, period: '2025-01', category, included });
  await assert.rejects(syncOverage(id, { subWorkspaceId: other, period: '2025-01', category: 'sms', included: 1 }), { status: 404 });
  await assert.rejects(run('sms'), { status: 409 });
  await saveRule(id, { category: 'sms', fixed_unit_cents: 15 });
  await saveRule(id, { category: 'voice', fixed_unit_cents: 20 });
  await saveRule(id, { category: 'ai', fixed_unit_cents: 125 });
  const before = calls.length;
  await q(`INSERT INTO crm_messages(workspace_id,project_id,conversation_id,channel,direction,status,body,segments,created_at)
    VALUES (?, ?, 1, 'sms','outbound','delivered','ok',4,'2025-01-02'), (?, ?, 1, 'sms','outbound','failed','no',15,'2025-01-02')`, [sub,project,sub,project]);
  await assert.rejects(run('sms'), { status: 409 }); // missing rate is unknown, never free
  await q("INSERT INTO crm_phone_rates(workspace_id,project_id,sms_segment_rate,voice_minute_rate) VALUES (?, ?, 0.024, 0.075)", [sub,project]);
  await q(`INSERT INTO crm_call_sessions(workspace_id,project_id,provider_call_sid,direction,status,duration_sec,started_at)
    VALUES (?,?,'repA','inbound','completed',61,'2025-01-02'), (?,?,'repB','inbound','completed',40,'2025-01-02')`, [sub,project,sub,project]);
  await q(`INSERT INTO crm_ai_usage(workspace_id,project_id,feature,cost_micro,created_at)
    VALUES (?,?,'answer',50000,'2025-01-02'), (?,?,'answer',30000,'2025-01-02'), (?,?,'answer',30000,'2025-02-02')`,[sub,project,sub,project,sub,project]);
  assert.equal((await run('sms')).charge_cents,45);
  assert.equal((await run('sms')).cost_cents,10);
  assert.equal((await run('voice')).charge_cents,40);
  assert.equal((await run('ai')).charge_cents,125);
  assert.equal((await run('ai', 3)).charge_cents,0);
  await assert.rejects(run('ai',-1), { status: 400 });
  const rows = await q('SELECT * FROM rebill_ledger WHERE workspace_id=? AND sub_workspace_id=?',[id,sub]);
  assert.equal(rows.length,3);
  assert.ok(rows.every(row => row.status === 'recorded'));
  assert.equal(calls.length,before);
});

test('a usage meter cannot bill records linked to a different workspace or an unknown project', async () => {
  const { saveRule, syncOverage } = await import('../src/agency/rebilling.js');
  const agency = await tenant('meteragency','agency');
  const child = await tenant('meterchild');
  const other = await tenant('meterother');
  const [id,sub] = [agency.workspaceId,child.workspaceId];
  await q('UPDATE workspaces SET parent_workspace_id=? WHERE id=?',[id,sub]);
  const project = async (wid,name) => (await q('INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,?)',[wid,name,name+'.example'])).insertId;
  const owned = await project(sub,'ownedmeter');
  const foreign = await project(other.workspaceId,'privateother');
  const read = (category) => syncOverage(id,{subWorkspaceId:sub,category,period:'2025-01',included:0});
  for(const category of ['ai','sms','voice']) await saveRule(id,{category,fixed_unit_cents:100});
  for(const pid of [owned,foreign,null]){
    await q("INSERT INTO crm_ai_usage(workspace_id,project_id,feature,cost_micro,created_at) VALUES (?,?,'answer',30000,'2025-01-04')",[sub,pid]);
    if(!pid) continue;
    await q("INSERT INTO crm_phone_rates(workspace_id,project_id,sms_segment_rate,voice_minute_rate) VALUES (?,?,0.02,0.03)",[sub,pid]);
    await q("INSERT INTO crm_messages(workspace_id,project_id,conversation_id,channel,direction,status,body,segments,created_at) VALUES (?,?,1,'sms','outbound','delivered','private',2,'2025-01-04')",[sub,pid]);
    await q("INSERT INTO crm_call_sessions(workspace_id,project_id,provider_call_sid,direction,status,duration_sec,started_at) VALUES (?,?,?,'inbound','completed',75,'2025-01-04')",[sub,pid,'call'+pid]);
  }
  for(const [category,expected] of [['ai',100],['sms',200],['voice',200]]) {
    assert.equal((await read(category)).charge_cents,expected,category);
  }
});

test('a measured payment shows its agreed calculation and cannot resume an unrelated Checkout', async () => {
  const { saveRule, syncOverage, chargeLedger, recordUsage } = await import('../src/agency/rebilling.js');
  const { configureRebilling } = await import('../src/stripe-billing.js');
  const agency = await tenant('lineagency','agency');
  const client = await tenant('linechild');
  const id = agency.workspaceId, sub = client.workspaceId;
  await q('UPDATE workspaces SET is_agency=1 WHERE id=?',[id]);
  await q('UPDATE workspaces SET parent_workspace_id=? WHERE id=?',[id,sub]);
  const project = (await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?, 'Video', 'video.example')",[sub])).insertId;
  process.env.BILLING_STRIPE_CONNECT_ACCOUNTS=JSON.stringify({[id]:'acct_Correct'});
  configureRebilling();
  const period = '2025-02';
  await saveRule(id,{category:'sms',fixed_unit_cents:15});
  await q("INSERT INTO crm_phone_rates(workspace_id,project_id,sms_segment_rate,voice_minute_rate) VALUES (?,?,0.024,0.075)",[sub,project]);
  await q("INSERT INTO crm_messages(workspace_id,project_id,conversation_id,channel,direction,status,body,segments,created_at) VALUES (?,?,1,'sms','outbound','delivered','private message',10,'2025-02-04')",[sub,project]);
  await syncOverage(id,{subWorkspaceId:sub,category:'sms',period,included:2});
  await recordUsage(id,{subWorkspaceId:sub,category:'email',period,costCents:910,sourceRef:'other-note',note:'private margin'});
  await assert.rejects(recordUsage(id,{subWorkspaceId:sub,category:'sms',period,costCents:12,sourceRef:'OVERAGE:'+sub+':'+period+':sms'}), {status:400});
  await chargeLedger({id},{id:agency.userId},period);
  const page = await client.b.get('/billing');
  assert.equal(page.statusCode,200);
  assert.equal(page.headers['cache-control'],'private, no-store');
  assert.ok(!/fonts\.googleapis|cdn\.jsdelivr\.net\/npm\/chart|unpkg\.com\/htmx/.test(page.body));
  for(const value of ['10 measured','2 included','8 extra','15 cents','$1.20']) assert.ok(page.body.includes(value),value);
  assert.doesNotMatch(page.body,/private message|private margin|acct_Correct|overage:|0\.024/);
  const row = await one("SELECT id FROM rebill_ledger WHERE workspace_id=? AND sub_workspace_id=? AND category='sms'",[id,sub]);
  const send = () => client.b.post('/billing/usage',{line:row.id});
  const [first,second] = await Promise.all([send(),send()]);
  assert.equal(first.statusCode,303);
  assert.equal(first.headers.location,second.headers.location);
  const session = sessions.get(first.headers.location.split('/').pop());
  const original = structuredClone(session);
  for (const change of [{mode:'subscription'}, {currency:'eur'}, {amount_total:119}, {metadata:{...original.metadata,workspace_id:String(id)}}, {id:'cs_other'}]){
    Object.assign(session,structuredClone(original),change);
    assert.equal((await send()).statusCode,409);
  }
  Object.assign(session,original);
  assert.equal((await send()).headers.location,first.headers.location);
  await q("UPDATE rebill_ledger SET note='corrupted' WHERE workspace_id=? AND sub_workspace_id=? AND id=?",[id,sub,row.id]);
  assert.equal((await send()).statusCode,409);
  assert.doesNotMatch((await client.b.get('/billing')).body,/corrupted|Review \$1\.20/);
});

test('a duplicate manual source in one agency cannot reprice a different business',async()=>{
  const {recordUsage} = await import('../src/agency/rebilling.js');
  const {workspaceId:id} = await tenant('same-ref-agency','agency');
  const {workspaceId:a} = await tenant('same-ref-a');
  const {workspaceId:b} = await tenant('same-ref-b');
  await q('UPDATE workspaces SET parent_workspace_id=? WHERE id IN (?,?)',[id,a,b]);
  const line={category:'email',period:'2025-01',costCents:105,sourceRef:'same-source'};
  await recordUsage(id,{...line,subWorkspaceId:a});
  await assert.rejects(recordUsage(id,{...line,subWorkspaceId:b,costCents:501}),{status:409});
  const rows=await q('SELECT sub_workspace_id,charge_cents FROM rebill_ledger WHERE workspace_id=? AND source_ref=?',[id,line.sourceRef]);
  assert.deepEqual(rows.map(r=>[r.sub_workspace_id,r.charge_cents]),[[a,105]]);
});

async function claimNotice(workspaceId, kind, { due = true } = {}) {
  const row = await one("SELECT * FROM jobs WHERE workspace_id=? AND type='billing_notice' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.kind'))=? ORDER BY id DESC LIMIT 1", [workspaceId, kind]);
  assert.ok(row, kind);
  const lease = crypto.randomUUID();
  const changed = await q(`UPDATE jobs SET lease_token=?, state='running', lease_expires_at=DATE_ADD(NOW(),INTERVAL 90 SECOND)${due ? ', run_after=NOW()' : ''}
    WHERE workspace_id=? AND id=? AND state='queued'`, [lease, workspaceId, row.id]);
  assert.equal(changed.affectedRows, 1);
  return { ...row, lease_token: lease, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload };
}

test('a stale job, expired lease and delayed replay of an earlier delinquency cannot send', async () => {
  const { runBillingNotice } = await import('../src/jobs/billing-notice.js');
  const { userId, workspaceId, b } = await tenant('cycle');
  await q('UPDATE users SET email_verified_at=NOW() WHERE id=? AND workspace_id=?', [userId,workspaceId]);
  const sub = activate((await purchase(b)).headers.location);
  for (const [i, status] of ['active','past_due'].entries()) {
    sub.status = status;
    await deliver(event(sub, 'cycle'+i));
  }
  const old = await claimNotice(workspaceId, 'failed');
  sub.status = 'active';
  await deliver(event(sub, 'cycle2'));
  sub.status = 'past_due';
  await deliver(event(sub, 'cycle3'));
  const sent = [];
  const mail = async m => { sent.push(m); return { sent: true }; };
  assert.equal((await runBillingNotice(old, mail)).result.delivery, 'obsolete');
  const current = await claimNotice(workspaceId, 'failed');
  await q('UPDATE jobs SET lease_expires_at=DATE_SUB(NOW(),INTERVAL 1 MINUTE) WHERE workspace_id=? AND id=?', [workspaceId,current.id]);
  await runBillingNotice(current, mail);
  assert.equal(sent.length, 0);
});

test('a cancelation never enrolls anyone automatically and a direct owner can request or withdraw one reminder', async () => {
  const { b, userId, workspaceId, cookie } = await tenant('reminder');
  const sub = activate((await purchase(b)).headers.location);
  await deliver(event(sub,'rem1'));
  sub.status = 'canceled';
  await deliver(event(sub,'rem2','customer.subscription.deleted'));
  const url = '/billing/restart-reminder';
  const pending = async () => (await q("SELECT * FROM jobs WHERE workspace_id=? AND state='queued' AND type='billing_notice' AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.kind'))='restart'", [workspaceId]));
  assert.equal((await pending()).length, 0);
  assert.doesNotMatch((await b.get('/billing')).body, /Thinking of coming back/);
  assert.equal((await b.post(url, { reminder_choice: 'schedule' })).statusCode, 404);
  process.env.BILLING_LIFECYCLE_ENABLED = '1';
  try {
    assert.equal((await b.post(url, { reminder_choice: 'schedule' })).statusCode, 403);
    await q('UPDATE users SET email_verified_at=NOW() WHERE id=? AND workspace_id=?', [userId, workspaceId]);
    assert.equal((await app.inject({ method: 'POST', url, headers:{ cookie }, payload:{ reminder_choice:'schedule' } })).statusCode, 403);
    assert.equal((await b.post(url, {reminder_choice:'schedule'}, {'user-agent':'RankHubApp/3'})).statusCode, 403);
    assert.equal((await b.post(url, {reminder_choice:'invalid'})).statusCode, 400);
    assert.match((await b.get('/billing')).body, /Thinking of coming back/);
    const both = await Promise.all([1,2].map(() => b.post(url, { reminder_choice:'schedule',workspace_id:9999 })));
    assert.ok(both.every(r => r.statusCode===303));
    const rows = await pending();
    assert.equal(rows.length, 1);
    assert.ok(new Date(rows[0].run_after).getTime() > Date.now() + 6*86400000);
    assert.doesNotMatch(JSON.stringify(rows[0].payload), /@example/);
    assert.match((await b.get('/billing')).body, /Reminder scheduled/);
    assert.equal((await b.post(url, { reminder_choice:'cancel' })).statusCode, 303);
    assert.equal((await pending()).length, 0);
    assert.doesNotMatch((await b.get('/billing')).body, /Reminder scheduled/);
  } finally { delete process.env.BILLING_LIFECYCLE_ENABLED; }
});

test('one requested reminder is bound to the verified recipient, state, due time and current worker', async () => {
  const { runBillingNotice } = await import('../src/jobs/billing-notice.js');
  process.env.BILLING_LIFECYCLE_ENABLED = '1';
  try {
    const sent = [];
    const mail = async m => { sent.push(m); return { sent:true }; };
    for (const id of ['change','resume','valid']) {
      const { b, userId, workspaceId } = await tenant('restart'+id);
      const sub = activate((await purchase(b)).headers.location);
      await deliver(event(sub,'start'+id));
      sub.status = 'canceled';
      await deliver(event(sub,'stop'+id,'customer.subscription.deleted'));
      await q('UPDATE users SET email_verified_at=NOW() WHERE id=? AND workspace_id=?',[userId,workspaceId]);
      assert.equal((await b.post('/billing/restart-reminder',{reminder_choice:'schedule'})).statusCode,303);
      const job = await claimNotice(workspaceId,'restart',{due:false});
      await runBillingNotice(job, mail);
      assert.equal(sent.length,0);
      await q('UPDATE jobs SET run_after=NOW() WHERE id=? AND workspace_id=?',[job.id,workspaceId]);
      if(id==='change') await q("UPDATE users SET email='new-address@example.com' WHERE id=? AND workspace_id=?",[userId,workspaceId]);
      if(id==='resume') await q("UPDATE workspaces SET plan='pro' WHERE id=?",[workspaceId]);
      await Promise.all([1,2,3].map(()=>runBillingNotice(job,mail)));
    }
    assert.equal(sent.length,1);
    assert.equal(sent[0].to,'restartvalid@example.com');
    assert.match(sent[0].text,/requested/);
    assert.doesNotMatch(sent[0].text,/sub_|evt_|\?token=/);
  } finally { delete process.env.BILLING_LIFECYCLE_ENABLED; }
});

test('a reminder for the original trial cannot be repurposed after the project changes dates', async () => {
  const { startTrial, saveSettings } = await import('../src/field/receptionist.js');
  const { runBillingNotice } = await import('../src/jobs/billing-notice.js');
  const { workspaceId, userId } = await tenant('trialmail');
  await q('UPDATE users SET email_verified_at=NOW() WHERE workspace_id=? AND id=?', [workspaceId, userId]);
  const created = await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Trial Co','trial-mail.example')",[workspaceId]);
  const scope = { workspaceId, projectId: created.insertId, userId, role:'owner' };
  await saveSettings(scope, { business_name:'Trial Co', greeting:'Thank you for calling Trial Co.', services:'Plumbing', voice:'Polly.Joanna' });
  const trial = await startTrial(scope);
  const job = await claimNotice(workspaceId, 'trial');
  assert.equal(job.payload.endsAt, new Date(trial.trial_ends_at).toISOString());
  const update = async end => q('UPDATE field_receptionist_settings SET trial_ends_at=? WHERE workspace_id=? AND project_id=?', [end,workspaceId,scope.projectId]);
  const sent=[];
  const mail=async m=>{ sent.push(m);return {sent:true}; };
  const endsAt = new Date(Date.now()+2*86400000);
  await update(endsAt);
  assert.equal((await runBillingNotice(job,mail)).result.delivery,'obsolete');
  assert.equal(sent.length,0);
  await q('UPDATE jobs SET payload=? WHERE workspace_id=? AND id=?',[JSON.stringify({...job.payload,endsAt:endsAt.toISOString()}),workspaceId,job.id]);
  assert.equal((await runBillingNotice(job,mail)).result.delivery,'sent');
  assert.equal(sent.length,1);
  assert.match(sent[0].text,/Trial Co/);
});
