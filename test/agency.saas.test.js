// test/agency.saas.test.js - SaaS plans, subscriptions, recorded MRR, rebilling ledger, wallets, charge seam, affiliates
// (migration 305). Money is integer cents. Charging is only through the provider seam, with a fake provider here.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const providers = await import('../src/agency/providers.js');
const aff = await import('../src/agency/affiliates.js');
const { periodOf } = await import('../src/agency/util.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { providers.registerChargeProvider(null); providers.registerCatalogProvider(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); providers.registerChargeProvider(null); providers.registerCatalogProvider(null); });

async function agencyWithPlans() {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const starter = (await a.post('/agency/plans', { name: 'Starter', price: '49', apps: ['seo', 'crm'], max_users: 3 })).json();
  const pro = (await a.post('/agency/plans', { name: 'Pro', price: '120', interval_months: 12, apps: ['seo', 'crm', 'field', 'books'], base_plan: 'pro' })).json();
  return { a, starter, pro };
}

test('plans: validated, deduplicated by name, never grant agency power, owned by the agency', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const bad = [{ name: 'X', apps: ['seo', 'wordpress'] }, { name: 'X', apps: [] , base_plan: 'pro' }, { name: 'X', base_plan: 'agency' }, { name: 'X', base_plan: 'internal' }, { name: 'X', price: '-5' }, { name: 'X', price: '1.999' }, { name: 'X', interval_months: 5 }, { name: 'X', max_users: 0 }, { name: '' }];
  for (const b of bad) assert.equal((await a.post('/agency/plans', { apps: ['seo'], ...b })).statusCode, 400, JSON.stringify(b));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM saas_plans')).n), 0);
  const p = (await a.post('/agency/plans', { name: 'Starter', price: '49.50', apps: ['seo', 'crm'], max_users: 3, max_projects: 2 })).json();
  const row = await one('SELECT * FROM saas_plans WHERE id = ?', [p.id]);
  assert.equal(row.price_cents, 4950);
  assert.equal(row.apps, 'seo,crm');
  assert.equal(row.base_plan, 'pro');
  assert.equal((await a.post('/agency/plans', { name: 'Starter', apps: ['seo'] })).statusCode, 409, 'duplicate name');
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  assert.equal((await b.post('/agency/plans', { name: 'Starter', apps: ['seo'] })).statusCode, 200, 'another agency may use the same name');
  assert.equal((await b.post(`/agency/plans/${p.id}/active`, { active: '0' })).statusCode, 404);
  assert.equal(Number((await one('SELECT active FROM saas_plans WHERE id = ?', [p.id])).active), 1);
  assert.equal(JSON.stringify((await b.get('/agency?tab=plans')).json().plans).includes('49'), false);
});

test('putting an account on a plan sets its entitlements, base plan and recorded price; changing and canceling work', async () => {
  const { a, starter, pro } = await agencyWithPlans();
  const sub = await newSub(a, 'Acme Roofing');
  let r = await a.post(`/agency/sub-accounts/${sub.id}/plan`, { plan_id: starter.id });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().monthly_cents, 4900);
  assert.deepEqual((await q("SELECT app FROM workspace_apps WHERE workspace_id = ? AND status = 'active' ORDER BY app", [sub.id])).map((x) => x.app), ['crm', 'seo']);
  assert.equal((await one('SELECT plan FROM workspaces WHERE id = ?', [sub.id])).plan, 'pro');
  r = await a.post(`/agency/sub-accounts/${sub.id}/plan`, { plan_id: pro.id });
  assert.equal(r.json().monthly_cents, 1000, 'a yearly price is shown per month');
  assert.deepEqual((await q("SELECT app FROM workspace_apps WHERE workspace_id = ? AND status = 'active' ORDER BY app", [sub.id])).map((x) => x.app), ['books', 'crm', 'field', 'seo']);
  assert.deepEqual((await q('SELECT kind FROM saas_events WHERE sub_workspace_id = ? ORDER BY id', [sub.id])).map((x) => x.kind), ['start', 'change']);
  // Downgrade to a smaller plan switches the extra apps off.
  await a.post(`/agency/sub-accounts/${sub.id}/plan`, { plan_id: starter.id });
  assert.deepEqual((await q("SELECT app FROM workspace_apps WHERE workspace_id = ? AND status = 'canceled' ORDER BY app", [sub.id])).map((x) => x.app).filter((x) => ['books', 'field'].includes(x)), ['books', 'field']);
  const c = await a.post(`/agency/sub-accounts/${sub.id}/plan/cancel`);
  assert.equal(c.statusCode, 200);
  assert.equal((await one('SELECT status FROM saas_subscriptions WHERE sub_workspace_id = ?', [sub.id])).status, 'canceled');
  assert.equal((await one('SELECT plan FROM workspaces WHERE id = ?', [sub.id])).plan, 'free');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/plan/cancel`)).statusCode, 404, 'nothing left to cancel');
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/plan`, { plan_id: 999999 })).statusCode, 404);
  // An archived plan cannot be assigned.
  await a.post(`/agency/plans/${starter.id}/active`, { active: '0' });
  assert.equal((await a.post(`/agency/sub-accounts/${sub.id}/plan`, { plan_id: starter.id })).statusCode, 404);
});

test('a plan can never be assigned across agencies, and the agency\'s own workspace is not a sub-account', async () => {
  const { a, starter } = await agencyWithPlans();
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  const subB = await newSub(b, 'B client');
  assert.equal((await a.post(`/agency/sub-accounts/${subB.id}/plan`, { plan_id: starter.id })).statusCode, 404);
  assert.equal((await b.post(`/agency/sub-accounts/${subB.id}/plan`, { plan_id: starter.id })).statusCode, 404, 'B cannot use A\'s plan');
  assert.equal((await a.post(`/agency/sub-accounts/${a.workspaceId}/plan`, { plan_id: starter.id })).statusCode, 404);
  assert.equal(await one('SELECT id FROM saas_subscriptions'), null);
  // Creating an account with another agency's plan or snapshot is refused and creates nothing.
  const planB = (await b.post('/agency/plans', { name: 'B plan', price: '5', apps: ['seo'] })).json();
  assert.equal((await a.post('/agency/sub-accounts', { name: 'Sneaky', domain: 'sneaky.example', plan_id: planB.id })).statusCode, 404);
  assert.equal(await one("SELECT id FROM workspaces WHERE name = 'Sneaky'"), null);
});

test('bulk assignment: many accounts at once, each re-checked; foreign ids fail alone', async () => {
  const { a, starter } = await agencyWithPlans();
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  const mine = [await newSub(a, 'One'), await newSub(a, 'Two'), await newSub(a, 'Three')];
  const theirs = await newSub(b, 'Theirs');
  const r = (await a.post('/agency/plans/bulk', { plan_id: starter.id, sub_ids: [...mine.map((m) => m.id), theirs.id, 'abc'] })).json();
  assert.equal(r.done, 3);
  assert.equal(r.failed, 1, 'the non-numeric id is dropped before it counts; the foreign one fails');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM saas_subscriptions WHERE status = 'active' AND workspace_id = ?", [a.workspaceId])).n), 3);
  assert.equal(await one('SELECT id FROM saas_subscriptions WHERE sub_workspace_id = ?', [theirs.id]), null);
  assert.equal((await a.post('/agency/plans/bulk', { plan_id: starter.id, sub_ids: [] })).statusCode, 400);
  assert.equal((await a.post('/agency/plans/bulk', { plan_id: starter.id, sub_ids: Array.from({ length: 201 }, (_, i) => i + 1) })).statusCode, 400);
});

test('special price: one account pays a different price; MRR, ARR and churn come from recorded subscriptions', async () => {
  const { a, starter, pro } = await agencyWithPlans();
  const [s1, s2, s3] = [await newSub(a, 'One'), await newSub(a, 'Two'), await newSub(a, 'Three')];
  await a.post(`/agency/sub-accounts/${s1.id}/plan`, { plan_id: starter.id });
  await a.post(`/agency/sub-accounts/${s2.id}/plan`, { plan_id: starter.id, special_price: '30', special_note: 'friend of the agency' });
  await a.post(`/agency/sub-accounts/${s3.id}/plan`, { plan_id: pro.id });
  let an = (await a.get('/agency?tab=plans')).json().analytics;
  assert.equal(an.mrr_cents, 4900 + 3000 + 1000);
  assert.equal(an.arr_cents, an.mrr_cents * 12);
  assert.equal(an.active_accounts, 3);
  assert.equal(an.arpa_cents, Math.round(8900 / 3));
  assert.equal(an.basis, 'recorded subscriptions, not collected payments');
  assert.deepEqual(an.by_plan.map((p) => [p.name, p.accounts, p.mrr_cents]), [['Starter', 2, 7900], ['Pro', 1, 1000]]);
  assert.equal((await a.post(`/agency/sub-accounts/${s2.id}/special-price`, { special_price: '' })).statusCode, 200, 'clearing goes back to the plan price');
  an = (await a.get('/agency?tab=plans')).json().analytics;
  assert.equal(an.mrr_cents, 4900 + 4900 + 1000);
  assert.equal((await a.post(`/agency/sub-accounts/${s1.id}/special-price`, { special_price: '-3' })).statusCode, 400);
  await a.post(`/agency/sub-accounts/${s3.id}/plan/cancel`);
  an = (await a.get('/agency?tab=plans')).json().analytics;
  assert.equal(an.active_accounts, 2);
  assert.equal(an.canceled_30d, 1);
  assert.equal(an.started_30d, 3);
  assert.equal(an.churn_pct_30d, null, 'every account started inside the window, so there is no base to divide by');
  await q("UPDATE saas_events SET created_at = DATE_SUB(NOW(), INTERVAL 60 DAY) WHERE kind = 'start'");
  an = (await a.get('/agency?tab=plans')).json().analytics;
  assert.equal(an.started_30d, 0);
  assert.equal(an.churn_pct_30d, 33.3, '1 canceled of the 3 that were active at the start of the window');
  // Another agency sees none of it.
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  assert.equal((await b.get('/agency?tab=plans')).json().analytics.mrr_cents, 0);
});

test('importing plans: pasted list works, a provider without a key says so, a fake provider\'s list is read', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const noKey = await a.post('/agency/plans/import', { source: 'provider' });
  assert.equal(noKey.statusCode, 501);
  assert.equal(noKey.json().error, 'needs_key');
  assert.equal((await a.post('/agency/plans/import', { products: 'not json' })).statusCode, 400);
  assert.equal((await a.post('/agency/plans/import', { products: '[]' })).statusCode, 400);
  const pasted = (await a.post('/agency/plans/import', { products: JSON.stringify([{ name: 'Basic', price_cents: 2900, interval_months: 1 }, { name: '', price_cents: 1 }]) })).json();
  assert.deepEqual(pasted.created, ['Basic']);
  assert.equal(pasted.skipped.length, 1);
  providers.registerCatalogProvider({ name: 'fake', listProducts: async () => ({ ok: true, products: [{ id: 'prod_fake_1', name: 'Basic', priceCents: 2900 }, { id: 'prod_fake_2', name: 'Plus', priceCents: 7900, intervalMonths: 1 }] }) });
  const viaProvider = (await a.post('/agency/plans/import', { source: 'provider' })).json();
  assert.deepEqual(viaProvider.created, ['Plus']);
  assert.deepEqual(viaProvider.skipped, ['Basic']);
  assert.equal((await one("SELECT provider_ref FROM saas_plans WHERE name = 'Plus'")).provider_ref, 'prod_fake_2');
});

// ------------------------------------------------------------------------------------------------ rebilling
test('rebilling: rules price usage, lines are idempotent, an account\'s own rule beats the default, nothing leaks across agencies', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  const [s1, s2] = [await newSub(a, 'One'), await newSub(a, 'Two')];
  const theirs = await newSub(b, 'Theirs');
  const period = periodOf();
  assert.equal((await a.post('/agency/rebilling/rules', { category: 'sms', markup_pct: '20' })).statusCode, 200);
  assert.equal((await a.post('/agency/rebilling/rules', { category: 'sms', sub_workspace_id: s2.id, markup_pct: '50' })).statusCode, 200);
  assert.equal((await a.post('/agency/rebilling/rules', { category: 'sms', sub_workspace_id: s2.id, markup_pct: '60' })).statusCode, 200, 'saving again updates, not duplicates');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM rebill_rules WHERE workspace_id = ? AND category = 'sms'", [a.workspaceId])).n), 2);
  for (const bad of [{ category: 'telegram' }, { category: 'sms', markup_pct: '-1' }, { category: 'sms', markup_pct: '5000' }, { category: 'sms', sub_workspace_id: theirs.id }]) {
    assert.ok([400, 404].includes((await a.post('/agency/rebilling/rules', bad)).statusCode), JSON.stringify(bad));
  }
  const use = (sub, ref, cost) => a.post('/agency/rebilling/usage', { sub_workspace_id: sub.id, category: 'sms', units: 100, cost_cents: cost, source_ref: ref, period });
  assert.equal((await use(s1, 'inv-1', 1000)).json().charge_cents, 1200);
  assert.equal((await use(s2, 'inv-2', 1000)).json().charge_cents, 1600);
  await use(s1, 'inv-1', 2000); // same reference: refreshed, not doubled
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM rebill_ledger WHERE workspace_id = ?", [a.workspaceId])).n), 2);
  assert.equal((await one("SELECT charge_cents FROM rebill_ledger WHERE source_ref = 'inv-1'")).charge_cents, 2400);
  assert.equal((await use(theirs, 'inv-x', 1)).statusCode, 404, 'not another agency\'s account');
  assert.equal((await a.post('/agency/rebilling/usage', { sub_workspace_id: s1.id, category: 'sms', cost_cents: 1.5, source_ref: 'bad' })).statusCode, 400);
  assert.equal((await a.post('/agency/rebilling/usage', { sub_workspace_id: s1.id, category: 'sms', cost_cents: 5, source_ref: 'x', period: '2026-13' })).statusCode, 400);
  // A fixed per-unit price (AI Employee style) replaces markup.
  await a.post('/agency/rebilling/rules', { category: 'ai', fixed_unit_cents: '7' });
  assert.equal((await a.post('/agency/rebilling/usage', { sub_workspace_id: s1.id, category: 'ai', units: 40, cost_cents: 100, source_ref: 'ai-1', period })).json().charge_cents, 280);
  // Bulk rule on several accounts.
  const bulk = (await a.post('/agency/rebilling/rules', { category: 'email', markup_pct: '10', sub_ids: [s1.id, s2.id, theirs.id] })).json();
  assert.equal(bulk.done, 2);
  assert.equal(bulk.failed, 1);
  // The summary is per agency.
  const sum = (await a.get(`/agency?tab=rebilling&period=${period}`)).json().summary;
  assert.equal(sum.totals.cost_cents, 2000 + 1000 + 100);
  assert.equal(sum.totals.charge_cents, 2400 + 1600 + 280);
  assert.equal(sum.totals.margin_cents, sum.totals.charge_cents - sum.totals.cost_cents);
  assert.equal(sum.accounts.length, 2);
  assert.equal((await b.get(`/agency?tab=rebilling&period=${period}`)).json().summary.totals.cost_cents, 0);
});

test('SEO data usage rolls up per account and month, once', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const s1 = await newSub(a, 'One');
  const other = await tenant(app, 'other@example.com', { plan: 'pro' });
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, ts) VALUES (?,?,?,NOW())', [s1.id, 'serp', 0.0125]);
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, ts) VALUES (?,?,?,NOW())', [s1.id, 'serp', 0.05]);
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, ts) VALUES (?,?,?,NOW())', [other.workspaceId, 'serp', 9]);
  await a.post('/agency/rebilling/rules', { category: 'data', markup_pct: '100' });
  const period = periodOf();
  assert.equal((await a.post('/agency/rebilling/sync', { period })).json().accounts, 1);
  await a.post('/agency/rebilling/sync', { period });
  const rows = await q("SELECT cost_cents, charge_cents, units FROM rebill_ledger WHERE workspace_id = ?", [a.workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cost_cents, 6, '$0.0625 is 6 cents');
  assert.equal(rows[0].charge_cents, 12);
  assert.equal(Number(rows[0].units), 2);
});

test('wallets: entries are signed cents; settling draws down only what fits; a stranger\'s wallet is untouchable', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  const s1 = await newSub(a, 'One');
  const theirs = await newSub(b, 'Theirs');
  const period = periodOf();
  await a.post('/agency/rebilling/usage', { sub_workspace_id: s1.id, category: 'sms', cost_cents: 500, source_ref: 'r1', period });
  await a.post('/agency/rebilling/usage', { sub_workspace_id: s1.id, category: 'voice', cost_cents: 800, source_ref: 'r2', period });
  assert.equal((await a.post(`/agency/wallets/${s1.id}/entry`, { kind: 'topup', amount_cents: '-600' })).statusCode, 200, 'a top-up is always positive');
  assert.equal((await one('SELECT amount_cents FROM wallet_entries WHERE sub_workspace_id = ?', [s1.id])).amount_cents, 600);
  assert.equal((await a.post(`/agency/wallets/${s1.id}/entry`, { kind: 'topup', amount_cents: '0' })).statusCode, 400);
  assert.equal((await a.post(`/agency/wallets/${s1.id}/entry`, { kind: 'gift', amount_cents: '5' })).statusCode, 400);
  assert.equal((await a.post(`/agency/wallets/${theirs.id}/entry`, { kind: 'topup', amount_cents: '999' })).statusCode, 404);
  const settled = (await a.post(`/agency/wallets/${s1.id}/settle`, { period })).json();
  assert.equal(settled.settled, 1, 'the 500 fits in 600; the 800 does not');
  assert.equal(settled.balance_cents, 100);
  assert.equal((await one("SELECT status FROM rebill_ledger WHERE source_ref = 'r1'")).status, 'charged');
  assert.equal((await one("SELECT status FROM rebill_ledger WHERE source_ref = 'r2'")).status, 'recorded');
  assert.equal((await a.post(`/agency/wallets/${s1.id}/settle`, { period })).json().settled, 0, 'settling twice does not charge twice');
  const w = (await a.get('/agency?tab=rebilling')).json().wallets;
  assert.equal(Number(w.find((x) => x.sub_workspace_id === s1.id).balance_cents), 100);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM wallet_entries WHERE sub_workspace_id = ?', [theirs.id])).n), 0);
});

test('charging goes only through the provider seam: no provider = needs key and no change; a fake provider charges once per line', async () => {
  const a = await tenant(app, 'a@example.com', { agencyOn: true });
  const s1 = await newSub(a, 'One');
  const period = periodOf();
  await a.post('/agency/rebilling/usage', { sub_workspace_id: s1.id, category: 'sms', cost_cents: 500, source_ref: 'r1', period });
  const none = await a.post('/agency/rebilling/charge', { period });
  assert.equal(none.statusCode, 501);
  assert.equal(none.json().error, 'needs_key');
  assert.equal((await one("SELECT status FROM rebill_ledger WHERE source_ref = 'r1'")).status, 'recorded');
  assert.equal((await a.post(`/agency/wallets/${s1.id}/topup`, { amount_cents: '1000' })).statusCode, 501);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM wallet_entries')).n), 0, 'no top-up was recorded without a provider');
  const calls = [];
  providers.registerChargeProvider({ name: 'fake', charge: async (c) => { calls.push(c); return c.amountCents === 777 ? { ok: false, error: 'declined' } : { ok: true, providerRef: `fake_${c.ref}` }; } });
  await a.post('/agency/rebilling/usage', { sub_workspace_id: s1.id, category: 'voice', cost_cents: 777, source_ref: 'r2', period });
  const r = (await a.post('/agency/rebilling/charge', { period })).json();
  assert.equal(r.charged, 1);
  assert.equal(r.failed, 1);
  assert.deepEqual(calls.map((c) => c.amountCents).sort(), [500, 777]);
  assert.ok(calls.every((c) => /^rebill:\d+$/.test(c.ref) && c.agencyWorkspaceId === a.workspaceId && c.subWorkspaceId === s1.id));
  assert.equal((await one("SELECT status, provider_ref FROM rebill_ledger WHERE source_ref = 'r1'")).provider_ref.startsWith('fake_rebill:'), true);
  assert.equal((await one("SELECT status FROM rebill_ledger WHERE source_ref = 'r2'")).status, 'recorded', 'a declined line stays recorded');
  calls.length = 0;
  await a.post('/agency/rebilling/charge', { period });
  assert.deepEqual(calls.map((c) => c.amountCents), [777], 'the charged line is never charged again');
  assert.equal((await a.post(`/agency/wallets/${s1.id}/topup`, { amount_cents: '1000' })).statusCode, 200);
  assert.equal((await one("SELECT status, amount_cents FROM wallet_entries WHERE sub_workspace_id = ?", [s1.id])).status, 'charged');
});

// ------------------------------------------------------------------------------------------------ affiliates
test('affiliates: no percent set means no commission; tiers and the upgrade split accrue once per month; paid is a mark', async () => {
  const { a, starter } = await agencyWithPlans();
  const [s1] = [await newSub(a, 'One', { plan_id: starter.id })];
  const top = (await a.post('/agency/affiliates', { name: 'Top Referrer', email: 'top@example.com' })).json();
  const mid = (await a.post('/agency/affiliates', { name: 'Mid Referrer', parent_affiliate_id: top.id })).json();
  const up = (await a.post('/agency/affiliates', { name: 'Upgrade Referrer' })).json();
  assert.match(top.code, /^[A-Z0-9-]{3,24}$/);
  assert.match(top.portal_token, new RegExp(`^rha_${a.workspaceId}\\.[A-Za-z0-9_-]{43}$`));
  assert.notEqual((await one('SELECT portal_hash FROM affiliates WHERE id = ?', [top.id])).portal_hash, top.portal_token);
  assert.equal((await a.post('/agency/affiliates', { name: 'Dupe', code: top.code })).statusCode, 409);
  assert.equal((await a.post('/agency/affiliates', { name: 'Bad code', code: 'no spaces!' })).statusCode, 400);
  assert.equal((await a.post('/agency/affiliates/referral', { sub_workspace_id: s1.id, affiliate_id: mid.id, upgrade_affiliate_id: up.id })).statusCode, 200);
  const period = periodOf();
  assert.equal((await a.post('/agency/affiliates/accrue', { period })).json().lines, 0, 'the program is off and no percent is set');
  assert.equal((await a.post('/agency/affiliates/program', { enabled: '1', tier1_pct: '110' })).statusCode, 400);
  assert.equal((await a.post('/agency/affiliates/program', { enabled: '1', tier1_pct: '20', tier2_pct: '5', upgrade_split_pct: '25' })).statusCode, 200);
  assert.equal((await a.post('/agency/affiliates/accrue', { period })).json().lines, 3);
  await a.post('/agency/affiliates/accrue', { period }); // again: same lines
  const lines = await q('SELECT affiliate_id, tier, role, base_cents, amount_cents FROM affiliate_commissions ORDER BY tier, role');
  assert.equal(lines.length, 3);
  const by = (aff2, tier, role) => lines.find((l) => Number(l.affiliate_id) === Number(aff2) && l.tier === tier && l.role === role);
  assert.equal(by(mid.id, 1, 'referrer').amount_cents, 735, '20% of 4900 = 980, minus the 25% (245) given to the upgrade referrer');
  assert.equal(by(up.id, 1, 'upgrade').amount_cents, 245);
  assert.equal(by(top.id, 2, 'referrer').amount_cents, 245, '5% of 4900 goes to whoever brought the referrer');
  assert.equal(by(mid.id, 1, 'referrer').base_cents, 4900);
  // The dashboard shows what is owed; marking paid is only a mark.
  const dash = (await a.get(`/agency?tab=affiliates&period=${period}`)).json().dash;
  assert.equal(dash.owed_cents, 735 + 245 + 245);
  const ids = dash.lines.map((l) => l.id);
  assert.equal((await a.post('/agency/affiliates/paid', { ids: ids.slice(0, 1) })).json().paid, 1);
  assert.equal((await a.post('/agency/affiliates/paid', { ids: ids.slice(0, 1) })).json().paid, 0, 'already paid');
  // A cancelled account stops accruing.
  await a.post(`/agency/sub-accounts/${s1.id}/plan/cancel`);
  await q('DELETE FROM affiliate_commissions WHERE status = ?', ['accrued']);
  assert.equal((await a.post('/agency/affiliates/accrue', { period })).json().lines, 0);
});

test('affiliates: another agency cannot credit, pay or reset them; the private page shows only that affiliate', async () => {
  const { a, starter } = await agencyWithPlans();
  const b = await tenant(app, 'b@example.com', { agencyOn: true });
  const s1 = await newSub(a, 'One', { plan_id: starter.id });
  const subB = await newSub(b, 'B client');
  const mine = (await a.post('/agency/affiliates', { name: 'Mine' })).json();
  const other = (await a.post('/agency/affiliates', { name: 'Other One' })).json();
  const theirs = (await b.post('/agency/affiliates', { name: 'Theirs' })).json();
  assert.equal((await a.post('/agency/affiliates/referral', { sub_workspace_id: s1.id, affiliate_id: theirs.id })).statusCode, 404, 'not B\'s affiliate');
  assert.equal((await b.post('/agency/affiliates/referral', { sub_workspace_id: s1.id, affiliate_id: theirs.id })).statusCode, 404, 'not A\'s account');
  assert.equal((await a.post('/agency/affiliates', { name: 'Child', parent_affiliate_id: theirs.id })).statusCode, 404);
  assert.equal((await b.post(`/agency/affiliates/${mine.id}/portal`)).statusCode, 404);
  assert.equal((await b.post(`/agency/affiliates/${mine.id}/status`, { status: 'paused' })).statusCode, 404);
  await a.post('/agency/affiliates/program', { enabled: '1', tier1_pct: '10' });
  await a.post('/agency/affiliates/referral', { sub_workspace_id: s1.id, affiliate_id: mine.id });
  await a.post('/agency/affiliates/accrue', { period: periodOf() });
  const lineId = (await one('SELECT id FROM affiliate_commissions')).id;
  assert.equal((await b.post('/agency/affiliates/paid', { ids: [lineId] })).json().paid, 0);
  assert.equal((await one('SELECT status FROM affiliate_commissions WHERE id = ?', [lineId])).status, 'accrued');
  // The private page.
  const page = await app.inject({ method: 'GET', url: `/affiliate/${mine.portal_token}`, headers: { accept: 'application/json' } });
  assert.equal(page.statusCode, 200);
  assert.equal(page.json().name, 'Mine');
  assert.equal(page.json().referrals, 1);
  assert.equal(page.json().owed_cents, 490);
  assert.ok(!page.body.includes('One') && !page.body.includes('Other One') && !page.body.includes('Theirs'), 'no account or affiliate names');
  assert.equal((await app.inject({ method: 'GET', url: `/affiliate/rha_${a.workspaceId}.${'A'.repeat(43)}` })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: `/affiliate/rha_${b.workspaceId}.${mine.portal_token.split('.')[1]}` })).statusCode, 404, 'the right secret under another agency id is nothing');
  const reset = (await a.post(`/agency/affiliates/${mine.id}/portal`)).json();
  assert.equal((await app.inject({ method: 'GET', url: `/affiliate/${mine.portal_token}` })).statusCode, 404, 'the old link died');
  assert.equal((await app.inject({ method: 'GET', url: `/affiliate/${reset.portal_token}` })).statusCode, 200);
  await a.post(`/agency/affiliates/${mine.id}/status`, { status: 'paused' });
  assert.equal((await app.inject({ method: 'GET', url: `/affiliate/${reset.portal_token}` })).statusCode, 404, 'a paused affiliate has no page');
  void other; void subB;
});

test('creating an account can credit its referrer in one step', async () => {
  const { a, starter } = await agencyWithPlans();
  const m = (await a.post('/agency/affiliates', { name: 'Mine' })).json();
  const sub = await newSub(a, 'One', { plan_id: starter.id, affiliate_id: m.id });
  const ref = await one('SELECT referrer_id FROM affiliate_referrals WHERE sub_workspace_id = ?', [sub.id]);
  assert.equal(Number(ref.referrer_id), Number(m.id));
  void aff;
  const member = await addUser(app, a.workspaceId, 'm@example.com', 'member');
  assert.equal((await member.post('/agency/affiliates', { name: 'Nope' })).statusCode, 403);
});
