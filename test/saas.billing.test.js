import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
process.env.GHL_PIT = '';
process.env.SMTP_HOST = '';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { applyBillingEvent, billingSummary, billingLinks } = await import('../src/billing.js');
const { handleWebhook } = await import('../src/integrations/ghl.js');
const { reserveSpend, settleSpend, markSpendUncertain, releaseSpend, spendSummary } = await import('../src/budgets.js');
const { call, cacheKey, makeClient } = await import('../src/data/dataforseo.js');
const { withContext } = await import('../src/context.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
async function resetBillingTables() {
  for (const table of ['billing_events','billing_subscriptions','billing_accounts','billing_mutex','usage_provenance','spend_reservations','budget_locks','usage_ledger','api_cache','login_tokens','workspace_apps','users','workspaces']) await q(`DELETE FROM \`${table}\``);
}
beforeEach(async () => { await resetBillingTables(); process.env.DATA_GLOBAL_DAILY_LIMIT_USD = '25'; });
after(closePool);
const event = (overrides = {}) => ({ eventId: 'purchase-1', customerId: 'buyer-1', subscriptionId: 'sub-1', email: 'buyer@example.com', plan: 'pro', action: 'purchase', occurredAt: '2026-09-01T00:00:00.000Z', ...overrides });
async function workspace(plan = 'free') {
  const row = await q('INSERT INTO workspaces (name,slug,plan) VALUES (?, UUID(), ?)', ['Budget test',plan]);
  return row.insertId;
}
const providerReply = (cost = 0.01) => ({ status_code: 20000, cost, tasks: [{ status_code: 20000, cost, result: [{ items: [] }] }] });

test('concurrent duplicate events provision exactly once; older events cannot restore a canceled subscription', async () => {
  const results = await Promise.all(Array.from({ length: 6 }, () => applyBillingEvent(event())));
  assert.equal(results.filter(r => !r.duplicate).length, 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM users')).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM billing_events')).n), 1);
  const canceled = await applyBillingEvent(event({ eventId: 'cancel-3', action: 'cancel', occurredAt: '2026-09-03T00:00:00Z' }));
  assert.equal(canceled.plan, 'free');
  const stale = await applyBillingEvent(event({ eventId: 'renew-2', action: 'renew', occurredAt: '2026-09-02T00:00:00Z' }));
  assert.equal(stale.ignored, true);
  assert.equal((await one('SELECT plan FROM workspaces')).plan, 'free');
  const summary = await billingSummary(canceled.workspaceId);
  assert.equal(summary.subscription.status, 'canceled');
});

test('customer and subscription mapping cannot transfer an entitlement between tenants', async () => {
  await applyBillingEvent(event());
  await applyBillingEvent(event({ eventId: 'other-1', customerId: 'buyer-2', subscriptionId: 'sub-2', email: 'other@example.com' }));
  await assert.rejects(applyBillingEvent(event({ eventId: 'steal', email: 'other@example.com', occurredAt: '2026-09-02T00:00:00Z' })), { code: 'mapping_conflict' });
  await assert.rejects(applyBillingEvent(event({ eventId: 'duplicate-content', customerId: 'buyer-2', email: 'other@example.com', occurredAt: '2026-09-02T00:00:00Z' })), { code: 'mapping_conflict' });
  await assert.rejects(applyBillingEvent(event({ plan: 'agency' })), { code: 'mapping_conflict' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM billing_events')).n), 2, 'failed transaction leaves no partial event');
});

test('a cancellation delivered before initial purchase remains authoritative', async () => {
  const canceled = await applyBillingEvent(event({ eventId: 'cancel-first', action: 'cancel', occurredAt: '2026-09-03T00:00:00Z' }));
  assert.equal(canceled.plan, 'free');
  const purchase = await applyBillingEvent(event());
  assert.equal(purchase.ignored, true);
  assert.equal(purchase.plan, 'free');
});

test('payment failure reduces allowance and recovery restores the purchased plan', async () => {
  await applyBillingEvent(event());
  const failed = await applyBillingEvent(event({ eventId: 'failed', action: 'payment_failed', occurredAt: '2026-09-02T00:00:00Z' }));
  assert.equal(failed.plan, 'free');
  assert.equal((await billingSummary(failed.workspaceId)).subscription.status, 'past_due');
  const recovered = await applyBillingEvent(event({ eventId: 'recovered', action: 'payment_succeeded', occurredAt: '2026-09-03T00:00:00Z' }));
  assert.equal(recovered.plan, 'pro');
});

test('canceling an old subscription does not cancel its replacement', async () => {
  await applyBillingEvent(event());
  await applyBillingEvent(event({ eventId: 'new-sub', subscriptionId: 'sub-2', plan: 'agency', occurredAt: '2026-09-02T00:00:00Z' }));
  const obsolete = await applyBillingEvent(event({ eventId: 'old-cancel', action: 'cancel', occurredAt: '2026-09-03T00:00:00Z' }));
  assert.equal(obsolete.ignored, true);
  assert.equal(obsolete.plan, 'agency');
  const oldRenewal = await applyBillingEvent(event({ eventId: 'old-renewal', action: 'payment_succeeded', occurredAt: '2026-09-04T00:00:00Z' }));
  assert.equal(oldRenewal.ignored, true);
  assert.equal(oldRenewal.plan, 'agency');
});

test('webhook replays never regenerate sign-in links; missing SMTP produces no token or log', async () => {
  let sends = 0;
  const mail = { sendMail: async () => { sends++; return { sent: true }; } };
  await handleWebhook(event(), { mail });
  await handleWebhook(event(), { mail });
  assert.equal(sends, 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM login_tokens')).n), 1);
  await resetBillingTables();
  let logged = false;
  const result = await handleWebhook(event(), { log: () => { logged = true; } });
  assert.equal(result.magicLink, 'email_not_configured');
  assert.equal(logged, false);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM login_tokens')).n), 0);
});

test('billing URLs must be configured HTTPS links; unsafe URLs never appear', () => {
  process.env.BILLING_PRO_CHECKOUT_URL = 'javascript:alert(1)';
  process.env.BILLING_PORTAL_URL = 'https://pay.example.com/portal';
  assert.equal(billingLinks().checkout.pro, null);
  assert.equal(billingLinks().portal, 'https://pay.example.com/portal');
  delete process.env.BILLING_PRO_CHECKOUT_URL;
  delete process.env.BILLING_PORTAL_URL;
});

test('parallel tenant reservations cannot overrun the monthly allowance', async () => {
  const workspaceId = await workspace();
  const results = await Promise.allSettled(Array.from({ length: 15 }, () => reserveSpend({ workspaceId, provider: 'fake', endpoint: 'race', estimateUsd: 0.1 })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 10);
  assert.equal((await spendSummary(workspaceId)).pendingUsd, 1);
  assert.ok(results.filter(r => r.status === 'rejected').every(r => r.reason.code === 'cap_reached'));
});

test('global limit is atomic across workspaces and providers', async () => {
  process.env.DATA_GLOBAL_DAILY_LIMIT_USD = '0.5';
  const a = await workspace('pro'); const b = await workspace('pro');
  const results = await Promise.allSettled(Array.from({ length: 12 }, (_,i) => reserveSpend({ workspaceId: i % 2 ? a : b, provider: i % 2 ? 'claude' : 'dataforseo', endpoint: 'race', estimateUsd: 0.1 })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 5);
  assert.ok(results.filter(r => r.status === 'rejected').every(r => r.reason.code === 'global_cap_reached'));
});

test('settlement is idempotent and actual spend plus pending stays within remaining allowance', async () => {
  const workspaceId = await workspace();
  const reservation = await reserveSpend({ workspaceId, provider: 'claude', endpoint: 'messages', estimateUsd: 0.6 });
  await Promise.all([settleSpend(reservation.id, { actualUsd: 0.4 }),settleSpend(reservation.id, { actualUsd: 0.4 })]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM usage_ledger')).n), 1);
  await assert.rejects(settleSpend(reservation.id, { actualUsd: 0.5 }), { code: 'settlement_conflict' });
  await reserveSpend({ workspaceId, provider: 'dataforseo', endpoint: 'live', estimateUsd: 0.6 });
  await assert.rejects(reserveSpend({ workspaceId, provider: 'claude', endpoint: 'more', estimateUsd: 0.000001 }), { code: 'cap_reached' });
});

test('ambiguous calls retain their reservation and reject retries until explicitly reconciled', async () => {
  const workspaceId = await workspace();
  const request = { workspaceId, provider: 'fake', endpoint: 'live', estimateUsd: 0.8, dedupeKey: 'same-provider-request' };
  const reservation = await reserveSpend(request);
  await markSpendUncertain(reservation.id);
  await q('UPDATE spend_reservations SET review_after = NOW() - INTERVAL 1 DAY');
  await assert.rejects(reserveSpend(request), { code: 'spend_request_exists' });
  await assert.rejects(reserveSpend({ ...request, dedupeKey: 'other-call' }), { code: 'cap_reached' });
  await releaseSpend(reservation.id, { reason: 'Provider invoice confirms no charge: test-ref' });
  await reserveSpend(request);
});

test('cache-only browsing never spends, including force and stale results; source charge remains visible', async () => {
  const workspaceId = await workspace();
  let calls = 0;
  const http = async () => { calls++; return providerReply(0.015); };
  const endpoint = 'backlinks/summary/live'; const task = { target: 'example.com' };
  const client = makeClient({ workspaceId, cacheOnly: true });
  await assert.rejects(client.call(endpoint, task, { http, force: true, cacheOnly: false }), { code: 'needs_run' });
  assert.equal(calls, 0);
  await call(endpoint, task, { workspaceId, http });
  await q('UPDATE api_cache SET fetched_at = NOW() - INTERVAL 30 DAY');
  const cached = await client.call(endpoint, task, { http, force: true });
  assert.equal(calls, 1);
  assert.equal(cached.cached, true);
  assert.equal(cached.stale, true);
  assert.equal(cached.cost, 0);
  assert.equal(cached.sourceCost, 0.015);
  const source = await one('SELECT p.source_cost_usd,l.cost_usd FROM usage_provenance p JOIN usage_ledger l ON l.id=p.ledger_id WHERE l.cached=1');
  assert.equal(Number(source.source_cost_usd), 0.015);
  assert.equal(Number(source.cost_usd), 0);
});

test('DataForSEO request timeout is not retried and identical rerun is blocked', async () => {
  const workspaceId = await workspace();
  let calls = 0;
  const request = () => call('backlinks/summary/live', { target: 'timeout.example.com' }, { workspaceId, http: async () => { calls++; throw new Error('timeout'); } });
  await assert.rejects(request(), /timeout/);
  await assert.rejects(request(), { code: 'spend_request_exists' });
  assert.equal(calls, 1);
  assert.equal((await one('SELECT state FROM spend_reservations')).state, 'uncertain');
});

test('cache keys preserve nested request values', () => {
  assert.notEqual(cacheKey('x', { filters: { term: 'a' } }), cacheKey('x', { filters: { term: 'b' } }));
  assert.equal(cacheKey('x', { a: { x:1,y:2 },b:3 }), cacheKey('x', { b:3,a:{ y:2,x:1 } }));
});

test('direct adapter calls cannot override a read-only execution context', async () => {
  const workspaceId = await workspace();
  let calls = 0;
  await withContext({ allowPaid: false }, async () => {
    await assert.rejects(call('backlinks/summary/live', { target: 'read-only.example.com' }, { workspaceId, force: true, cacheOnly: false, http: async () => { calls++; return providerReply(); } }), { code: 'needs_run' });
  });
  assert.equal(calls, 0);
});

test('concurrent request contexts preserve both paid policy and billed workspace', async () => {
  const owner = await workspace(); const other = await workspace();
  const endpoint = 'backlinks/summary/live';
  let calls = 0;
  const http = async () => { calls++; await new Promise(resolve => setTimeout(resolve, 20)); return providerReply(); };
  await Promise.all([
    withContext({ workspaceId: owner, allowPaid: true }, () => call(endpoint, { target: 'owner.example.com' }, { workspaceId: other, http })),
    withContext({ allowPaid: false }, async () => assert.rejects(call(endpoint, { target: 'reader.example.com' }, { workspaceId: owner, http }), { code: 'needs_run' })),
  ]);
  assert.equal(calls, 1);
  assert.equal(Number((await one('SELECT workspace_id FROM usage_ledger WHERE cached=0')).workspace_id), owner);
});
