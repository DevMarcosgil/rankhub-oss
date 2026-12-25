// test/entitlements.test.js — program P1: workspace_apps rows, plan defaults, the helper, and the 148 back-fill.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, migrate } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const ent = await import('../src/entitlements.js');
const { APPS, appHome } = await import('../src/ia.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const ws = async (plan = 'free') => (await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, UUID(), ?)', ['Apps test', plan])).insertId;

test('APP_KEYS, APPS and APP_HOME list the six apps', () => {
  assert.deepEqual(ent.APP_KEYS, ['seo', 'crm', 'field', 'concierge', 'books', 'pm']);
  assert.deepEqual(APPS, ent.APP_KEYS);
  assert.equal(appHome('concierge'), '/concierge/home');
  assert.equal(appHome('books'), '/books/home');
  assert.equal(appHome('nope'), '/seo/dashboard');
});

test('every plan names its default apps; internal has all five', () => {
  assert.deepEqual(PLANS.free.apps, ['seo']);
  assert.deepEqual(PLANS.pro.apps, ['seo', 'crm', 'field']);
  assert.deepEqual(PLANS.agency.apps, ['seo', 'crm', 'field']);
  assert.deepEqual(PLANS.internal.apps, ent.APP_KEYS);
});

test('appsFor with no rows: the plan bundle from PLANS for every plan (final review item 2)', async () => {
  const free = await ws('free');
  assert.deepEqual([...await ent.appsFor(free)].sort(), ['seo'], 'free with no rows: PLANS.free.apps, seo only');
  assert.deepEqual([...await ent.appsFor(free, { plan: 'free' })].sort(), ['seo']);
  const pro = await ws('pro');
  assert.deepEqual([...await ent.appsFor(pro)].sort(), ['crm', 'field', 'seo'], 'pro with no rows: the pro bundle');
  const internal = await ws('internal');
  assert.deepEqual([...await ent.appsFor(internal)], PLANS.internal.apps, 'internal with no rows: all six');
  assert.deepEqual(PLANS.free.apps, ['seo'], 'PLANS.free.apps is the free bundle');
});

test('appsFor reads active rows; with no rows at all it falls back to the plan bundle (review focus 1)', async () => {
  const id = await ws('pro');
  assert.deepEqual([...await ent.appsFor(id, { plan: 'pro' })].sort(), ['crm', 'field', 'seo'], 'no rows: the pro bundle');
  await ent.setWorkspaceApps(id, ['seo', 'books'], { status: 'active', source: 'billing', provider: 'ghl', subscriptionId: 'sub-1' });
  assert.deepEqual([...await ent.appsFor(id)].sort(), ['books', 'seo'], 'rows win over the plan default');
  await ent.setWorkspaceApps(id, ['books'], { status: 'canceled', source: 'billing', provider: 'ghl', subscriptionId: 'sub-1' });
  assert.deepEqual([...await ent.appsFor(id)], ['seo'], 'a canceled row is not an entitlement');
  const rows = await ent.appRows(id);
  assert.equal(rows.find((r) => r.app === 'books').status, 'canceled');
  assert.equal(rows.find((r) => r.app === 'books').subscription_id, 'sub-1');
});

test('setWorkspaceApps refuses an unknown app key and never deletes rows', async () => {
  const id = await ws();
  await assert.rejects(ent.setWorkspaceApps(id, ['seo', 'payroll'], { source: 'owner' }), /Unknown app/);
  await ent.setWorkspaceApps(id, ['seo'], { source: 'legacy' });
  await ent.setWorkspaceApps(id, ['crm'], { source: 'owner' });
  assert.equal((await ent.appRows(id)).length, 2);
});

test('hasApp: a session for an entitled workspace is true, a missing app false, no auth false', async () => {
  const id = await ws('free');
  await ent.setWorkspaceApps(id, ['seo'], { source: 'legacy' });
  const auth = { kind: 'session', user: { id: 1, role: 'owner' }, workspace: { id, plan: 'free' } };
  assert.equal(await ent.hasApp(auth, 'seo'), true);
  assert.equal(await ent.hasApp(auth, 'crm'), false);
  assert.equal(await ent.hasApp(null, 'seo'), false);
  assert.equal(await ent.hasApp(auth, 'nope'), false, 'an unknown key is never enabled');
});

test('148 back-fill: three legacy apps for every workspace, five internal for internal; replay is a no-op', async () => {
  const free = await ws('free'); const internal = await ws('internal');
  // resetTables emptied workspace_apps; replay the data statements the way db.js migrate() would (the file is resumable)
  const fs = await import('node:fs');
  const sql = fs.readFileSync(new URL('../migrations/148_workspace_apps.sql', import.meta.url), 'utf8');
  const data = sql.split('\n').filter((l) => /^(INSERT|UPDATE)/.test(l));
  for (const s of data) await q(s);
  for (const s of data) await q(s); // replay
  assert.deepEqual((await ent.appRows(free)).map((r) => `${r.app}:${r.status}:${r.source}`).sort(), ['crm:active:legacy', 'field:active:legacy', 'seo:active:legacy']);
  assert.deepEqual((await ent.appRows(internal)).map((r) => `${r.app}:${r.source}`).sort(), ['books:internal', 'concierge:internal', 'crm:internal', 'field:internal', 'seo:internal']);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM workspace_apps')).n), 8);
});

const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { normaliseBillingEvent, applyBillingEvent, billingLinks, webhookPlan, lockSubscriptionRows, reassertPlanApps } = await import('../src/billing.js');
const { getPool } = await import('../src/db.js');
const event = (o = {}) => ({ eventId: 'e-1', customerId: 'c-1', subscriptionId: 'sub-1', email: 'buyer@example.com', plan: 'pro', action: 'purchase', occurredAt: '2026-09-01T00:00:00.000Z', ...o });

test('signup seeds the plan bundle in the same transaction', async () => {
  // Since the products were priced (Phase 0, Dec 2026) a signup gets exactly its plan's bundle: free is seo only.
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'new@example.com', password: 'longenough123', workspaceName: 'New Co' });
  assert.deepEqual((await ent.appRows(workspaceId)).map((r) => `${r.app}:${r.source}`), ['seo:billing']);
  const { workspaceId: internalId } = await createWorkspaceWithOwner({ email: 'int@example.com', password: 'longenough123', workspaceName: 'Int', plan: 'internal' });
  assert.deepEqual((await ent.appRows(internalId)).map((r) => r.app), ent.APP_KEYS);
  assert.ok((await ent.appRows(internalId)).every((r) => r.source === 'internal'));
});

test('normaliseBillingEvent: apps list, product names, or the plan bundle; unknown app refused', () => {
  assert.deepEqual(normaliseBillingEvent(event({ apps: ['crm', 'books'] })).apps, ['crm', 'books']);
  assert.deepEqual(normaliseBillingEvent(event({ apps: 'crm, books' })).apps, ['crm', 'books']);
  assert.deepEqual(normaliseBillingEvent(event({ product: 'rankhub-books' })).apps, ['books']);
  assert.deepEqual(normaliseBillingEvent(event({ product: ['RankHub-CRM', 'rankhub-field'] })).apps, ['crm', 'field']);
  assert.deepEqual(normaliseBillingEvent(event()).apps, ['seo', 'crm', 'field'], 'plan only: the pro bundle');
  assert.deepEqual(normaliseBillingEvent(event({ action: 'cancel' })).apps, [], 'a cancellation with no apps names none: the subscription row says which');
  assert.throws(() => normaliseBillingEvent(event({ apps: ['payroll'] })), /Unknown app/);
  assert.throws(() => normaliseBillingEvent(event({ product: 'rankhub-payroll' })), /Unknown app/);
});

test('billing: activation upserts rows per app; cancel locks only that subscription (review focus 2, 3)', async () => {
  const a = await applyBillingEvent(event({ apps: ['seo', 'crm'] }));
  assert.deepEqual(a.apps.sort(), ['crm', 'seo']);
  const rows = await ent.appRows(a.workspaceId);
  assert.ok(rows.every((r) => r.source === 'billing' && r.subscription_id === 'sub-1' && r.status === 'active'));
  const stored = (await one('SELECT apps FROM billing_subscriptions WHERE subscription_id = ?', ['sub-1'])).apps;
  assert.deepEqual(typeof stored === 'string' ? JSON.parse(stored) : stored, ['seo', 'crm']); // driver may hand back a parsed JSON column
  // a second subscription pays for books; a legacy row (field) exists from before billing
  await ent.setWorkspaceApps(a.workspaceId, ['field'], { source: 'legacy' });
  const b = await applyBillingEvent(event({ eventId: 'e-2', subscriptionId: 'sub-2', apps: ['books'], occurredAt: '2026-09-02T00:00:00.000Z' }));
  assert.deepEqual(b.apps.sort(), ['books', 'crm', 'field', 'seo']);
  // cancel sub-1 (superseded by sub-2, so the plan stays pro): seo and crm (sub-1's rows) lock, then the plan
  // bundle is re-asserted for them (active, billing, no subscription); books (sub-2) and field are never touched
  const c = await applyBillingEvent(event({ eventId: 'e-3', subscriptionId: 'sub-1', action: 'cancel', occurredAt: '2026-09-03T00:00:00.000Z' }));
  assert.deepEqual(c.apps.sort(), ['books', 'crm', 'field', 'seo']);
  const after = await ent.appRows(a.workspaceId);
  for (const app of ['seo', 'crm']) {
    const r = after.find((x) => x.app === app);
    assert.deepEqual([r.status, r.source, r.subscription_id], ['active', 'billing', null], `${app}: re-asserted from the plan bundle`);
  }
  assert.deepEqual(['status', 'subscription_id'].map((k) => after.find((r) => r.app === 'books')[k]), ['active', 'sub-2']);
  assert.equal(after.find((r) => r.app === 'field').status, 'active');
  // payment failure on sub-2: books past_due, nothing else moves
  const d = await applyBillingEvent(event({ eventId: 'e-4', subscriptionId: 'sub-2', action: 'payment_failed', occurredAt: '2026-09-04T00:00:00.000Z' }));
  assert.deepEqual(d.apps.sort(), ['crm', 'field', 'seo']);
  assert.equal((await ent.appRows(a.workspaceId)).find((r) => r.app === 'books').status, 'past_due');
  // a stale event (older than the last one on sub-1) changes nothing: seo is not re-pointed at sub-1
  const stale = await applyBillingEvent(event({ eventId: 'e-5', subscriptionId: 'sub-1', apps: ['seo'], occurredAt: '2026-09-02T12:00:00.000Z' }));
  assert.equal(stale.ignored, true);
  const seo = (await ent.appRows(a.workspaceId)).find((r) => r.app === 'seo');
  assert.deepEqual([seo.source, seo.subscription_id], ['billing', null]);
});

test('billing: an upgrade to a new subscription survives the old one being canceled (final review item 1a)', async () => {
  const pro = await applyBillingEvent(event({ subscriptionId: 'sub-1', plan: 'pro', occurredAt: '2026-09-01T00:00:00.000Z' }));
  assert.ok((await ent.appRows(pro.workspaceId)).every((r) => r.subscription_id === 'sub-1'));
  const agency = await applyBillingEvent(event({ eventId: 'e-u2', subscriptionId: 'sub-2', plan: 'agency', occurredAt: '2026-09-02T00:00:00.000Z' }));
  assert.equal(agency.plan, 'agency');
  const out = await applyBillingEvent(event({ eventId: 'e-u3', subscriptionId: 'sub-1', action: 'cancel', occurredAt: '2026-09-03T00:00:00.000Z' }));
  assert.equal(out.plan, 'agency', 'a superseded cancel keeps the plan');
  const rows = await ent.appRows(pro.workspaceId);
  assert.deepEqual(rows.map((r) => `${r.app}:${r.status}:${r.source}:${r.subscription_id}`), ['seo:active:billing:sub-2', 'crm:active:billing:sub-2', 'field:active:billing:sub-2']);
});

test('billing: a payment failure on the superseded subscription changes nothing (final review item 1b)', async () => {
  const pro = await applyBillingEvent(event({ subscriptionId: 'sub-1', plan: 'pro', occurredAt: '2026-09-01T00:00:00.000Z' }));
  await applyBillingEvent(event({ eventId: 'e-f2', subscriptionId: 'sub-2', plan: 'agency', occurredAt: '2026-09-02T00:00:00.000Z' }));
  const before = await ent.appRows(pro.workspaceId);
  await applyBillingEvent(event({ eventId: 'e-f3', subscriptionId: 'sub-1', action: 'payment_failed', occurredAt: '2026-09-03T00:00:00.000Z' }));
  const after = await ent.appRows(pro.workspaceId);
  const view = (rows) => rows.map((r) => `${r.app}:${r.status}:${r.source}:${r.subscription_id}:${r.ends_at}`);
  assert.deepEqual(view(after), view(before));
  assert.ok(after.every((r) => r.status === 'active' && r.subscription_id === 'sub-2'));
});

test('billing: a plan-only renewal keeps the apps stored on the subscription (final review item 4)', async () => {
  const a = await applyBillingEvent(event({ apps: ['books'], occurredAt: '2026-09-01T00:00:00.000Z' }));
  const r = await applyBillingEvent(event({ eventId: 'e-r2', action: 'renew', plan: 'pro', occurredAt: '2026-09-02T00:00:00.000Z' }));
  assert.equal(r.ignored, false);
  assert.deepEqual(r.apps, ['books']);
  const stored = (await one('SELECT apps FROM billing_subscriptions WHERE subscription_id = ?', ['sub-1'])).apps;
  assert.deepEqual(typeof stored === 'string' ? JSON.parse(stored) : stored, ['books']);
  assert.deepEqual((await ent.appRows(a.workspaceId)).filter((x) => x.subscription_id === 'sub-1').map((x) => x.app), ['books'], 'no seo/crm/field rows for sub-1');
  await applyBillingEvent(event({ eventId: 'e-r3', action: 'cancel', occurredAt: '2026-09-03T00:00:00.000Z' }));
  const books = (await ent.appRows(a.workspaceId)).find((x) => x.app === 'books');
  assert.deepEqual([books.status, books.subscription_id], ['canceled', 'sub-1']);
  // a plan-only activation with nothing stored still gets the plan bundle
  assert.equal(normaliseBillingEvent(event()).appsSource, 'plan');
  assert.equal(normaliseBillingEvent(event({ apps: ['crm'] })).appsSource, 'event');
  assert.equal(normaliseBillingEvent(event({ product: 'rankhub-crm' })).appsSource, 'product');
});

test('webhook: a product-only per-app event on a pro workspace keeps the plan (final review item 5)', async () => {
  assert.equal(webhookPlan({ product: 'rankhub-crm' }), undefined, 'an app product is not a plan');
  assert.equal(webhookPlan({ product: 'Pro' }), 'pro', 'a plan-name product is the plan, any case');
  assert.equal(webhookPlan({ product: 'agency', plan: 'free' }), 'free', 'an explicit plan wins');
  assert.equal(webhookPlan({ customData: { plan: 'pro' } }), 'pro');
  assert.throws(() => normaliseBillingEvent(event({ plan: undefined })), /A plan is required/, 'no plan and no app named is still refused');
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'shop@example.com', password: 'longenough123', workspaceName: 'Shop', plan: 'pro' });
  const body = { email: 'shop@example.com', action: 'purchase', product: 'rankhub-crm', eventId: 'e-w1', customerId: 'c-w1', subscriptionId: 'sub-crm', occurredAt: '2026-09-01T00:00:00.000Z' };
  // the shape routes/extra.js hands to applyBillingEvent
  const r = await applyBillingEvent({ ...body, plan: webhookPlan(body), product: body.product });
  assert.equal(r.ok, true);
  assert.equal(r.plan, 'pro');
  assert.equal((await one('SELECT plan FROM workspaces WHERE id = ?', [workspaceId])).plan, 'pro', 'workspace plan unchanged');
  const crm = (await ent.appRows(workspaceId)).find((x) => x.app === 'crm');
  assert.deepEqual([crm.status, crm.source, crm.subscription_id], ['active', 'billing', 'sub-crm']);
  const sub = await one('SELECT plan, apps FROM billing_subscriptions WHERE subscription_id = ?', ['sub-crm']);
  assert.equal(sub.plan, 'pro');
  assert.deepEqual(typeof sub.apps === 'string' ? JSON.parse(sub.apps) : sub.apps, ['crm']);
});

test('billing: a plan-only event never takes over internal rows; plan-only pro then cancel drops to the free bundle', async () => {
  const { workspaceId: internalId } = await createWorkspaceWithOwner({ email: 'int2@example.com', password: 'longenough123', workspaceName: 'Int2', plan: 'internal' });
  await applyBillingEvent(event({ email: 'int2@example.com', customerId: 'c-int', subscriptionId: 'sub-int' }));
  await applyBillingEvent(event({ eventId: 'e-i2', email: 'int2@example.com', customerId: 'c-int', subscriptionId: 'sub-int', action: 'cancel', occurredAt: '2026-09-02T00:00:00.000Z' }));
  const rows = await ent.appRows(internalId);
  assert.deepEqual(rows.map((r) => r.app), ent.APP_KEYS);
  assert.ok(rows.every((r) => r.source === 'internal' && r.status === 'active'));
  const pro = await applyBillingEvent(event({ eventId: 'e-p1', email: 'pro@example.com', customerId: 'c-pro', subscriptionId: 'sub-pro' }));
  assert.deepEqual(pro.apps.sort(), ['crm', 'field', 'seo']);
  const out = await applyBillingEvent(event({ eventId: 'e-p2', email: 'pro@example.com', customerId: 'c-pro', subscriptionId: 'sub-pro', action: 'cancel', occurredAt: '2026-09-02T00:00:00.000Z' }));
  assert.deepEqual(out.apps, ['seo'], 'after the cancel only the free bundle (seo) stays active');
  const r = await ent.appRows(pro.workspaceId);
  assert.deepEqual(r.map((x) => `${x.app}:${x.status}:${x.source}:${x.subscription_id}`), ['seo:active:billing:null', 'crm:canceled:billing:sub-pro', 'field:canceled:billing:sub-pro']);
});

test('billing: the cancel sequence step by step: the lock cancels that subscription\'s rows, the re-assert restores the plan bundle (final review item 6)', async () => {
  const pro = await applyBillingEvent(event({ eventId: 'e-q1', email: 'seq@example.com', customerId: 'c-seq', subscriptionId: 'sub-seq' }));
  const cancel = { ...normaliseBillingEvent(event({ eventId: 'e-q2', email: 'seq@example.com', customerId: 'c-seq', subscriptionId: 'sub-seq', action: 'cancel', occurredAt: '2026-09-02T00:00:00.000Z' })) };
  const conn = await getPool().getConnection();
  try {
    await lockSubscriptionRows(conn, cancel, pro.workspaceId);
    let rows = await ent.appRows(pro.workspaceId);
    assert.deepEqual(rows.map((x) => `${x.app}:${x.status}:${x.source}:${x.subscription_id}`), ['seo:canceled:billing:sub-seq', 'crm:canceled:billing:sub-seq', 'field:canceled:billing:sub-seq'], 'after the lock');
    assert.ok(rows.every((x) => x.ends_at), 'the lock stamps ends_at');
    await reassertPlanApps(conn, pro.workspaceId);
    rows = await ent.appRows(pro.workspaceId);
    assert.deepEqual(rows.map((x) => `${x.app}:${x.status}:${x.source}:${x.subscription_id}`), ['seo:active:billing:null', 'crm:active:billing:null', 'field:active:billing:null'], 'after the re-assert (the workspace still holds the pro plan in this step-by-step, so the pro bundle is restored)');
  } finally { conn.release(); }
});

test('billing: the free-bundle fallback never steals an app another subscription still pays for', async () => {
  const a = await applyBillingEvent(event({ apps: ['crm'], occurredAt: '2026-09-01T00:00:00.000Z' }));
  await applyBillingEvent(event({ eventId: 'e-b1', subscriptionId: 'sub-2', apps: ['seo'], occurredAt: '2026-09-02T00:00:00.000Z' }));
  await applyBillingEvent(event({ eventId: 'e-b2', subscriptionId: 'sub-1', action: 'cancel', occurredAt: '2026-09-03T00:00:00.000Z' }));
  let seo = (await ent.appRows(a.workspaceId)).find((r) => r.app === 'seo');
  assert.deepEqual([seo.status, seo.source, seo.subscription_id], ['active', 'billing', 'sub-2']);
  await applyBillingEvent(event({ eventId: 'e-b3', subscriptionId: 'sub-2', action: 'cancel', occurredAt: '2026-09-04T00:00:00.000Z' }));
  const rows = await ent.appRows(a.workspaceId);
  seo = rows.find((r) => r.app === 'seo');
  assert.deepEqual([seo.status, seo.source], ['active', 'billing']);
  const crm = rows.find((r) => r.app === 'crm');
  assert.deepEqual([crm.status, crm.source, crm.subscription_id], ['active', 'billing', null], 'crm locked by the superseded sub-1 cancel, then re-asserted from the still-pro plan bundle');
});

test('billing: a stale-by-timestamp cancel is ignored and locks nothing', async () => {
  const a = await applyBillingEvent(event({ apps: ['seo', 'crm'], occurredAt: '2026-09-05T00:00:00.000Z' }));
  const stale = await applyBillingEvent(event({ eventId: 'e-s2', action: 'cancel', occurredAt: '2026-09-01T00:00:00.000Z' }));
  assert.equal(stale.ignored, true);
  assert.deepEqual(stale.apps.sort(), ['crm', 'seo']);
  assert.ok((await ent.appRows(a.workspaceId)).every((r) => r.status === 'active'));
});

test('normaliseBillingEvent: an unfamiliar product token is refused, plan names are ignored', () => {
  assert.throws(() => normaliseBillingEvent(event({ product: 'rankhub-starter' })), { message: 'Unknown app "starter". Apps are seo, crm, field, concierge, books, pm.' });
  assert.throws(() => normaliseBillingEvent(event({ product: 'Pro Monthly' })), { message: 'Unknown app "pro monthly". Apps are seo, crm, field, concierge, books, pm.' });
  assert.deepEqual(normaliseBillingEvent(event({ product: ['rankhub-pro', 'rankhub-books'] })).apps, ['books']);
});

test('billingLinks().apps reads only the five env names and only https', () => {
  process.env.BILLING_BOOKS_CHECKOUT_URL = 'https://pay.example.com/books';
  process.env.BILLING_CRM_CHECKOUT_URL = 'http://insecure.example.com/crm';
  delete process.env.BILLING_SEO_CHECKOUT_URL;
  const links = billingLinks().apps;
  assert.equal(links.books, 'https://pay.example.com/books');
  assert.equal(links.crm, null, 'http is refused');
  assert.equal(links.seo, null, 'unset hides the link');
  assert.deepEqual(Object.keys(links), ent.APP_KEYS);
});
