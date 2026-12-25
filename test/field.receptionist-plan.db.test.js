import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.RECEPTIONIST_PAID_PLAN = '1';
process.env.CRM_TWILIO_ENABLED = '0';
const available = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, getPool, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { appsFor, fallbackApps } = await import('../src/entitlements.js');
const { PLANS } = await import('../src/plans.js');
const { applyBillingEvent } = await import('../src/billing.js');
const r = await import('../src/field/receptionist.js');
let app;
before(async () => { assert.ok(available); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function tenant(plan = 'pro') {
  const email = randomUUID() + '@example.com';
  const { workspaceId, userId } = await createWorkspaceWithOwner({ workspaceName: 'Test', email, plan, password: randomUUID() });
  await q('UPDATE users SET email_verified_at=NOW() WHERE workspace_id=? AND id=?', [workspaceId, userId]);
  const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Test', randomUUID() + '.example']);
  const scope = { workspaceId, userId, projectId: p.insertId };
  const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now()+3600000 }) });
  const path = '/field/ai-receptionist?project=' + scope.projectId;
  const post = action => browser.post(path + '&format=json', { action, project: scope.projectId });
  const html = async () => (await browser.get(path)).body;
  await r.saveSettings(scope, { business_name: 'Test', greeting: 'Hello', hours: {}, services: [] });
  let at = Date.now()-10000;
  const pay = async (action='purchase', end=Date.now()+86400000) => {
    const result = await applyBillingEvent({ email, customerId:'cus'+workspaceId, subscriptionId:'sub'+workspaceId,
      plan, eventId:randomUUID(), action, occurredAt:new Date(at+=1000), currentPeriodEnd:new Date(end) });
    assert.equal(result.ignored,false);
    assert.equal(Number(result.workspaceId),workspaceId);
  };
  const state = async () => (await r.receptionistStatus({ workspaceId, projectId: scope.projectId })).plan;
  return { scope, post, html, pay, state, email };
}

test('signup and legacy fallback use the same PLANS bundle, including SEO-only Free', async () => {
  assert.deepEqual(PLANS.free.apps,['seo']);
  for (const plan of ['free','pro','agency','internal']) {
    const t = await tenant(plan);
    assert.deepEqual(await appsFor(t.scope.workspaceId),new Set(PLANS[plan].apps));
    assert.deepEqual(new Set(fallbackApps(plan)),new Set(PLANS[plan].apps));
    if (plan === 'free') {
      assert.equal((await t.post('start-trial')).statusCode,403);
      await assert.rejects(r.startTrial(t.scope),{ statusCode:403 });
    }
  }
});

test('a Field grant alone is not payment, and a forged POST does not activate a plan', async () => {
  const t = await tenant();
  assert.equal((await t.post('plan-on')).statusCode,409);
  await assert.rejects(r.setPlanStatus(t.scope,'active'),{ statusCode:409 });
  assert.equal((await r.getSettings(t.scope)).plan_status,'not_started');
  assert.doesNotMatch(await t.html(),/Use my workspace plan/);
  await q("UPDATE field_receptionist_settings SET plan_status='active' WHERE workspace_id=? AND project_id=?", [t.scope.workspaceId,t.scope.projectId]);
  assert.equal(r.planAnswers(await t.state()),false);
});

test('parallel trial starts share one 30-day window and switching off cannot restart it', async () => {
  const t = await tenant();
  const rows = await Promise.all(Array.from({length:6},()=>r.startTrial(t.scope)));
  const s = await r.getSettings(t.scope);
  assert.equal(s.trial_ends_at - s.trial_started_at,30*86400000);
  for (const row of rows) assert.equal(+row.trial_ends_at, +s.trial_ends_at);
  assert.equal((await t.state()).status,'trial');
  assert.equal((await t.post('plan-off')).statusCode,200);
  assert.equal((await t.post('start-trial')).statusCode,409);
  assert.equal((await t.state()).status,'off');
  assert.equal(+(await r.getSettings(t.scope)).trial_started_at,+s.trial_started_at);
});

test('trial converts via the billing processor, never via a redirect, then locks and recovers', async () => {
  const t = await tenant('agency');
  assert.equal((await t.post('start-trial')).statusCode,200);
  const start = await r.getSettings(t.scope);
  await t.pay();
  assert.equal((await t.state()).status,'active');
  assert.equal(+(await r.getSettings(t.scope)).trial_ends_at,+start.trial_ends_at);
  await t.pay('payment_failed');
  assert.equal(r.planAnswers(await t.state()),false);
  assert.equal((await t.post('plan-on')).statusCode,403);
  await t.pay('reactivate');
  assert.equal((await t.state()).status,'active');
  assert.equal((await t.post('plan-off')).statusCode,200);
  await t.pay('renew');
  assert.equal((await t.state()).status,'off');
  assert.equal((await t.post('plan-on')).statusCode,200);
  assert.equal((await r.getSettings(t.scope)).plan_status,'active');
  await t.pay('cancel');
  assert.equal(r.planAnswers(await t.state()),false);
});

test('an expired trial and a malformed trial cannot self-renew or answer', async () => {
  const t = await tenant();
  await r.startTrial(t.scope);
  for (const end of [new Date(Date.now()-86400000),null,new Date(Date.now()+40*86400000)]) {
    await q('UPDATE field_receptionist_settings SET trial_ends_at=? WHERE workspace_id=? AND project_id=?', [end,t.scope.workspaceId,t.scope.projectId]);
    assert.equal(r.planAnswers(await t.state()),false);
    await assert.rejects(r.startTrial(t.scope),{ statusCode:409 });
  }
});

test('a paid workspace needs an explicit project choice, and expired invoices do not qualify', async () => {
  const t = await tenant();
  await t.pay();
  assert.equal((await t.state()).status,'not_started');
  assert.equal((await t.post('plan-on')).statusCode,200);
  assert.equal((await t.state()).status,'active');
  await t.pay('renew',Date.now()-2000);
  assert.equal(r.planAnswers(await t.state()),false);
  assert.equal((await t.post('start-trial')).statusCode,409);
});

test('workspace, project, owner, and Field checks cannot be substituted for each other', async () => {
  const a = await tenant(), b = await tenant();
  await a.pay();
  for (const key of ['workspaceId','projectId','userId']) {
    const bad = { ...a.scope, [key]: b.scope[key] };
    await assert.rejects(r.setPlanStatus(bad,'active'), {statusCode:403});
    await assert.rejects(r.startTrial(bad), {statusCode:403});
  }
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?", [a.scope.workspaceId,a.scope.userId]);
  await assert.rejects(r.setPlanStatus(a.scope,'active'), {statusCode:403});
  assert.equal((await b.state()).status,'not_started');
});

test('the disabled flag preserves the manual plan control and old plan state', async () => {
  assert.equal(config.receptionistPaidPlan,true);
  config.receptionistPaidPlan = false;
  try {
    const t = await tenant();
    assert.match(await t.html(),/Use my workspace plan/);
    assert.equal((await t.post('plan-on')).statusCode,200);
    assert.equal((await t.state()).status,'active');
  } finally { config.receptionistPaidPlan = true; }
});

test('provision alone does not prove payment and cannot convert a running trial', async () => {
  const t = await tenant();
  await r.startTrial(t.scope);
  await t.pay('provision');
  assert.equal((await r.getSettings(t.scope)).plan_status,'trial');
  assert.equal((await t.post('plan-on')).statusCode,409);
  await t.pay('purchase');
  assert.equal((await r.getSettings(t.scope)).plan_status,'active');
});

test('late callbacks cannot log new calls or create leads after payment failure', async () => {
  const t = await tenant();
  await r.startTrial(t.scope);
  await t.pay();
  const settings = await r.getSettings(t.scope);
  await t.pay('payment_failed');
  const ev = { CallSid:'CAclosed', From:'+18595550190', CallStatus:'completed' };
  assert.equal(await r.ingestEvent(settings,'status',ev),null);
  assert.deepEqual(await r.listCalls(t.scope),[]);
});

test('a carrier identifier reused in another project cannot edit or disclose the first call', async () => {
  const t = await tenant();
  const { workspaceId } = t.scope;
  const { insertId } = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',[workspaceId,'Second','second.example']);
  const other = { ...t.scope, projectId:insertId };
  await r.saveSettings(other,{business_name:'Second',greeting:'Hello',hours:{},services:[]});
  await r.startTrial(other);
  await r.startTrial(t.scope);
  const settings = await r.getSettings(t.scope);
  const first = await r.ingestEvent(settings,'status',{CallSid:'CAduplicate',CallStatus:'in-progress'});
  assert.equal(first.status,'in-progress');
  const second = await r.ingestEvent(await r.getSettings(other),'status',{CallSid:'CAduplicate',CallStatus:'ringing',From:'+18595550190'});
  assert.equal(second,null);
  assert.deepEqual(await r.listCalls(other),[]);
  const [retained] = await r.listCalls(t.scope);
  assert.equal(retained.status,'in-progress');
  assert.equal(retained.from_number,'');
});

test('an app-only sale cannot borrow the workspace plan to convert a trial', async () => {
  const t = await tenant();
  await r.startTrial(t.scope);
  const result = await applyBillingEvent({ email:t.email, customerId:'cusApp', subscriptionId:'subApp',
    eventId:randomUUID(), product:'rankhub-field', action:'purchase', occurredAt:new Date(), currentPeriodEnd:new Date(Date.now()+86400000) });
  assert.equal(result.ignored,false);
  assert.equal((await r.getSettings(t.scope)).plan_status,'trial');
  assert.equal((await t.post('plan-on')).statusCode,409);
});

test('paid conversion ignores trials that ended before the purchase and preserves opt-out', async () => {
  const t = await tenant();
  await r.startTrial(t.scope);
  await q('UPDATE field_receptionist_settings SET trial_started_at=DATE_SUB(NOW(3),INTERVAL 31 DAY),trial_ends_at=DATE_SUB(NOW(3),INTERVAL 1 DAY) WHERE workspace_id=? AND project_id=?',
    [t.scope.workspaceId,t.scope.projectId]);
  await t.pay();
  assert.equal((await t.state()).status,'trial_expired');
  assert.equal((await t.post('plan-on')).statusCode,200);
  assert.equal((await t.state()).status,'active');
  assert.equal((await t.post('plan-off')).statusCode,200);
  await t.pay('renew');
  assert.equal((await t.state()).status,'off');
});

test('a Field revocation after the subscription read vetoes a late carrier update', async t => {
  const customer = await tenant();
  await r.startTrial(customer.scope);
  await customer.pay();
  const settings = await r.getSettings(customer.scope);
  assert.equal(r.planAnswers(await customer.state()),true);

  // Commit a real entitlement change between reads without depending on another
  // feature's schema, timing, or a second worker. Keep all query results intact.
  const pool = getPool(), query = pool.query.bind(pool);
  let revoked = false;
  t.mock.method(pool, 'query', async (sql, ...args) => {
    const response = await query(sql, ...args);
    if (!revoked && /\bworkspace_apps\b/i.test(sql)) {
      const [change] = await query("UPDATE workspace_apps SET status='past_due',ends_at=NOW() WHERE workspace_id=? AND app='field'",
        [customer.scope.workspaceId]);
      assert.equal(change.affectedRows,1);
      revoked = true;
    }
    return response;
  });
  const result = await r.ingestEvent(settings, 'status', { CallSid:'CArevoked', CallStatus:'in-progress' });
  assert.equal(revoked,true);
  assert.equal(result,null);
  assert.deepEqual(await r.listCalls(customer.scope),[]);
  assert.equal((await r.getSettings(customer.scope)).plan_status,'active');
});
