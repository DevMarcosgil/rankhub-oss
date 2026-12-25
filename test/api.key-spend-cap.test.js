// Per-key monthly spend limit (migration 440, 2026-11-13): a run key handed to an agent stops spending at its own
// limit, the limit shows on Settings > API keys and on GET /api/v1/usage, and a key or job without a limit is
// unchanged. No network: nothing here calls a provider; reserveSpend/settleSpend are exercised directly.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test-login';
process.env.DATAFORSEO_PASSWORD = 'test-password';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { resetRateLimits, parseSpendLimit } = await import('../src/api/keys.js');
const { reserveSpend, settleSpend, releaseSpend } = await import('../src/budgets.js');
const { withContext } = await import('../src/context.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); process.env.DATA_GLOBAL_DAILY_LIMIT_USD = '25'; });

async function owner(email) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: 'owner', workspace: `${email} co` });
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  return { browser, user };
}
async function mint(browser, fields) {
  const res = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run'], expires_days: '30', ...fields });
  const key = (res.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const row = key ? await one('SELECT * FROM api_keys WHERE prefix = ?', [key.slice(0, 10)]) : null;
  return { res, key, row, H: key ? { authorization: `Bearer ${key}` } : null };
}
const asKey = (workspaceId, apiKeyId, fn) => withContext({ workspaceId, priceAuth: { kind: 'api-key', apiKeyId } }, fn);
const reserve = (workspaceId, usd) => reserveSpend({ workspaceId, provider: 'dataforseo', endpoint: 'keywords_data/google_ads/search_volume/live', estimateUsd: usd });

test('parseSpendLimit: empty means no limit; dollars between 0 and 10,000', () => {
  assert.equal(parseSpendLimit(''), null);
  assert.equal(parseSpendLimit(undefined), null);
  assert.equal(parseSpendLimit('5'), 5);
  assert.equal(parseSpendLimit('$2.50'), 2.5);
  assert.equal(parseSpendLimit('0'), 0);
  assert.throws(() => parseSpendLimit('-1'), { code: 'invalid_spend_limit' });
  assert.throws(() => parseSpendLimit('abc'), { code: 'invalid_spend_limit' });
  assert.throws(() => parseSpendLimit('10001'), { code: 'invalid_spend_limit' });
});

test('a key with a limit stops at its limit; settled calls count at their charge; other keys and jobs are not limited by it', async () => {
  const { browser, user } = await owner('cap@example.com');
  const ws = user.workspace_id;
  const capped = await mint(browser, { max_spend_usd_month: '0.05' });
  assert.equal(Number(capped.row.max_spend_usd_month), 0.05);
  const open = await mint(browser, {});
  assert.equal(open.row.max_spend_usd_month, null);

  const first = await asKey(ws, capped.row.id, () => reserve(ws, 0.03));
  assert.equal((await one('SELECT api_key_id FROM spend_reservations WHERE id = ?', [first.id])).api_key_id, capped.row.id);
  await settleSpend(first.id, { actualUsd: 0.02 });
  // 0.02 settled + 0.03 estimate = 0.05: exactly at the limit is allowed.
  const second = await asKey(ws, capped.row.id, () => reserve(ws, 0.03));
  // 0.02 settled + 0.03 pending + 0.01 = 0.06 > 0.05: refused with the plan-cap code so every tool handles it.
  await assert.rejects(asKey(ws, capped.row.id, () => reserve(ws, 0.01)), (e) => e.code === 'cap_reached' && e.capScope === 'api_key' && /monthly limit is reached \(\$0\.05/.test(e.message));
  // A released (never charged) reservation frees its estimate again.
  await releaseSpend(second.id, { reason: 'test: provider never charged' });
  await asKey(ws, capped.row.id, () => reserve(ws, 0.03));

  // The key without a limit, and a job with no key in its context, still only answer to the plan cap.
  await asKey(ws, open.row.id, () => reserve(ws, 0.2));
  await withContext({ workspaceId: ws }, () => reserve(ws, 0.2));
  const noKey = await one('SELECT COUNT(*) AS n FROM spend_reservations WHERE api_key_id IS NULL');
  assert.equal(Number(noKey.n), 1);

  // A key id from another workspace never applies its limit here.
  const other = await owner('other@example.com');
  const foreign = await mint(other.browser, { max_spend_usd_month: '0' });
  await asKey(ws, foreign.row.id, () => reserve(ws, 0.01));
});

test('GET /api/v1/usage reports the calling key\'s limit, spend and remaining budget', async () => {
  const { browser, user } = await owner('usage@example.com');
  const ws = user.workspace_id;
  const capped = await mint(browser, { max_spend_usd_month: '1.5' });
  const r = await asKey(ws, capped.row.id, () => reserve(ws, 0.25));
  await settleSpend(r.id, { actualUsd: 0.2 });
  await asKey(ws, capped.row.id, () => reserve(ws, 0.1));
  const usage = (await app.inject({ method: 'GET', url: '/api/v1/usage', headers: capped.H })).json();
  assert.deepEqual(usage.key.scopes.sort(), ['read', 'run']);
  assert.equal(usage.key.max_spend_usd_month, 1.5);
  assert.equal(usage.key.month_spend_usd, 0.3);
  assert.equal(usage.key.remaining_usd, 1.2);

  const open = await mint(browser, {});
  const u2 = (await app.inject({ method: 'GET', url: '/api/v1/usage', headers: open.H })).json();
  assert.equal(u2.key.max_spend_usd_month, null);
  assert.equal(u2.key.remaining_usd, null);
  assert.equal(u2.key.month_spend_usd, 0);
});

test('Settings > API keys: the limit is validated and the list shows spend this month', async () => {
  const { browser, user } = await owner('page@example.com');
  const bad = await mint(browser, { max_spend_usd_month: '-3' });
  assert.equal(bad.res.statusCode, 400);
  assert.equal(bad.key, undefined);
  const good = await mint(browser, { max_spend_usd_month: '5' });
  const r = await asKey(user.workspace_id, good.row.id, () => reserve(user.workspace_id, 0.5));
  await settleSpend(r.id, { actualUsd: 0.25 });
  const page = await browser.get('/settings/api-keys');
  assert.match(page.body, /name="max_spend_usd_month"/);
  assert.match(page.body, /\$0\.25 of \$5\.00/);
  assert.match(page.body, /\(plan cap only\)|\$0\.25 of \$5\.00/);
});
