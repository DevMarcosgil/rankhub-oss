// Referral pilot — flag-off contract (REFERRALS unset): the conversion is dark
// and neither shell renders a referral surface, while Phase A (activation
// stamps + the funnel tool) stays live, since it is not flag-gated by design.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

delete process.env.REFERRALS;
Object.assign(process.env, {
  PAID_SIGNUP: '1',
  LIVE_EDIT: '1', // production parity: LIVE_EDIT is what keeps the harness toolkit present in the catalog
  BILLING_STRIPE_ENABLED: '1', BILLING_STRIPE_WEBHOOK_SECRET: 'whsec_' + 'fixture'.repeat(5),
  BILLING_STRIPE_SECRET_KEY: ['sk', 'test', 'localfixture'].join('_'),
  BILLING_STRIPE_PRO_PRICE: 'price_Pro', BILLING_STRIPE_AGENCY_PRICE: 'price_Agency',
  BILLING_STRIPE_HOSTED_PRICE: 'price_Hosted',
  SMTP_HOST: '',
});
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const referrals = await import('../src/referrals.js');
const { allTools } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

let app;
before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });

test('flag off: config dark, conversion refuses, Phase A tool still registered', async () => {
  assert.equal(config.referrals, false);
  const dark = await referrals.convertReferralForWorkspace({
    referredWorkspaceId: 1, signupIntent: { id: null, ref_code: 'ANYCODE' }, settings: { key: 'sk_test_x', live: false } });
  assert.equal(dark.status, 'dark', 'no conversion runs while REFERRALS is off');
  assert.equal(await one('SELECT id FROM referral_conversions LIMIT 1'), null, 'no conversion rows written');
  assert.ok(allTools().some((t) => t.path === '/harness/activation-funnel'), 'Phase A tool is in the catalog');
  assert.ok(getTool('harness/activation-funnel'), 'Phase A handler is registered');
});

test('flag off: Classic /billing and ROS referrals render no referral panel', async () => {
  const { workspaceId } = await createWorkspaceWithOwner({ workspaceName: 'Dark Co', email: 'dark@example.com', password: 'localtestonly', name: 'Dee Dark', plan: 'free' });
  const proj = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [workspaceId, 'Main', 'dark.example.com']);
  const b = createBrowser(app);
  const login = await b.post('/login', { email: 'dark@example.com', password: 'localtestonly' });
  assert.ok([200, 302, 303].includes(login.statusCode), 'owner login works: ' + login.statusCode);
  const billing = await b.get('/billing');
  assert.equal(billing.statusCode, 200);
  assert.doesNotMatch(billing.body, /Give a month, get a month/, 'no referral panel in Classic while the flag is off');
  assert.doesNotMatch(billing.body, /referral link/i, 'no referral link in Classic while the flag is off');
  const ros = await b.get('/ros/settings/referrals?project=' + proj.insertId);
  assert.equal(ros.statusCode, 404, 'ROS referral page 404s while the flag is off');
});
