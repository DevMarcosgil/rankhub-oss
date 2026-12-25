// Harness Stage 8 — Market Transactability (flag HARNESS_MARKET_TXN,
// migration 913) — DB suite against the full app: the txn routes exist
// with both flags on; with NO MARKET_STRIPE_* keys in the environment every
// money surface refuses with market_stripe_not_configured (the code ships
// dark and honest — no charge is ever faked); the exclusivity ledger is
// enforced at purchase (three buyers holding the same declared trade+area
// buy fine, the fourth is refused BEFORE a sale exists, and the ledger
// read shows counts only); tenant isolation holds (another workspace's
// sale is a 404 at checkout, its connect state invisible); both shell
// pages render the payouts/exclusivity block.
//   TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

const KNOWN_TOOL = MCP_TOOLS[0].name;
let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  assert.equal(process.env.MARKET_STRIPE_SECRET_KEY, undefined, 'this suite proves the not-configured law — no market Stripe key may be in the test env');
  config.agentLibrary = true;
  config.agentTemplates = true;
  config.agentMarket = true;
  config.harness.marketTxn = true;
  app = await buildApp({ logger: false });
});
after(async () => {
  config.harness.marketTxn = false;
  config.agentMarket = false; config.agentTemplates = false; config.agentLibrary = false;
  await app?.close(); await closePool();
});
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const json = (res) => JSON.parse(res.body);

async function tenant(email, pair = null) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Alpha', `alpha-${email.split('@')[0]}.example`])).insertId;
  if (pair) {
    await q('INSERT INTO onboarding_wizard (workspace_id, project_id, steps_json) VALUES (?,?,?)',
      [workspaceId, projectId, JSON.stringify({ business: { data: { trade: pair.trade, areas: pair.area } } })]);
  }
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId, b };
}

async function curator(email) {
  const t = await tenant(email);
  config.platformAdminUserIds = [...config.platformAdminUserIds, t.userId];
  return t;
}

function pkgPayload() {
  return {
    name: 'Lead Intake Agent', role: 'Answers new leads',
    brief: { job: 'Answer every new lead within 5 minutes.', facts_rule: 'Facts only from the job record.', anti_jobs: ['Never quote a price'], voice: 'Short and warm.' },
    tool_allowlist: [KNOWN_TOOL],
    credential_scope: { mode: 'review_only', scopes: [] },
    done_conditions: { done_when: ['Lead answered'], does_not_count: ['An unapproved draft'] },
    kill_criteria: ['Stop if the lead says STOP'],
    flow_bindings: [],
  };
}

async function liveListing(seller, cur, price = 2500) {
  const created = await seller.b.post(`/api/agents/packages?project=${seller.projectId}`, pkgPayload());
  assert.equal(created.statusCode, 201, created.body);
  const pkg = json(created).package;
  const listingRes = await seller.b.post(`/api/agents/market/listings?project=${seller.projectId}`, { package_id: pkg.id, price_cents: price });
  assert.equal(listingRes.statusCode, 201, listingRes.body);
  const listing = json(listingRes).listing;
  await seller.b.post(`/api/agents/market/listings/${listing.id}/submit?project=${seller.projectId}`, {});
  const approved = await cur.b.post(`/api/agents/market/listings/${listing.id}/approve?project=${cur.projectId}`, {});
  assert.equal(approved.statusCode, 200, approved.body);
  return json(approved).listing;
}

test('connect: status reads not_started; onboarding refuses while Stripe is not configured — no account row is faked', async () => {
  const seller = await tenant('txn-seller1@example.com');
  const res = await seller.b.get(`/api/agents/market/connect?project=${seller.projectId}`);
  assert.equal(res.statusCode, 200, res.body);
  const body = json(res);
  assert.equal(body.stripe_configured, false);
  assert.equal(body.connect.status, 'not_started');
  assert.equal(body.connect.stripe_account_id, null);
  const onboard = await seller.b.post(`/api/agents/market/connect/onboard?project=${seller.projectId}`, {});
  assert.equal(onboard.statusCode, 503, onboard.body);
  assert.equal(json(onboard).error, 'market_stripe_not_configured');
  const rows = await q('SELECT * FROM va_market_connect_accounts WHERE workspace_id = ?', [seller.workspaceId]);
  assert.equal(rows.length, 0, 'a refused onboarding writes nothing');
});

test('webhook: the route exists and refuses while no webhook secret is configured', async () => {
  const res = await app.inject({
    method: 'POST', url: '/api/agents/market/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=abc' },
    payload: JSON.stringify({ id: 'evt_x', type: 'checkout.session.completed', data: { object: {} } }),
  });
  assert.equal(res.statusCode, 503, res.body);
  assert.equal(JSON.parse(res.body).error, 'market_stripe_not_configured');
});

test('purchase + exclusivity: a declared buyer is granted a seat, recorded on the ledger, counts only on read', async () => {
  const seller = await tenant('txn-seller2@example.com');
  const buyer = await tenant('txn-buyer2@example.com', { trade: 'roofing', area: 'Richmond KY' });
  const cur = await curator('txn-curator2@example.com');
  const listing = await liveListing(seller, cur);
  const bought = await buyer.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${buyer.projectId}`, { project_id: buyer.projectId });
  assert.equal(bought.statusCode, 201, bought.body);
  const out = json(bought);
  assert.equal(out.sale.payment_status, 'pending_collection');
  assert.deepEqual(
    { granted: out.exclusivity.granted, existing: out.exclusivity.existing, taken: out.exclusivity.taken, cap: out.exclusivity.cap },
    { granted: true, existing: false, taken: 1, cap: 3 });
  const rows = await q('SELECT * FROM va_market_exclusivity WHERE workspace_id = ? AND status = \'active\'', [buyer.workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trade, 'roofing');
  assert.equal(rows[0].ref_id, out.sale.id);
  const read = json(await buyer.b.get(`/api/agents/market/exclusivity?project=${buyer.projectId}`));
  assert.equal(read.exclusivity.taken, 1);
  assert.equal(read.exclusivity.mine, true);
  assert.ok(!JSON.stringify(read.exclusivity).includes(String(seller.workspaceId)), 'the status read never names other holders');
});

test('exclusivity cap: three businesses hold the pair; the fourth purchase is refused before any sale exists', async () => {
  const seller = await tenant('txn-seller3@example.com');
  const cur = await curator('txn-curator3@example.com');
  const listing = await liveListing(seller, cur);
  const pair = { trade: 'roofing', area: 'Lexington KY' };
  for (const n of [1, 2, 3]) {
    const buyer = await tenant(`txn-cap${n}@example.com`, pair);
    const bought = await buyer.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${buyer.projectId}`, { project_id: buyer.projectId });
    assert.equal(bought.statusCode, 201, bought.body);
    assert.equal(json(bought).exclusivity.granted, true);
  }
  const fourth = await tenant('txn-cap4@example.com', pair);
  const refused = await fourth.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${fourth.projectId}`, { project_id: fourth.projectId });
  assert.equal(refused.statusCode, 409, refused.body);
  assert.equal(json(refused).error, 'exclusivity_cap_reached');
  // Nothing was recorded for the fourth buyer: no sale, no install, no seat.
  const sales = json(await fourth.b.get(`/api/agents/market/sales?project=${fourth.projectId}`));
  assert.equal(sales.purchases.length, 0);
  const pkgs = json(await fourth.b.get(`/api/agents/packages?project=${fourth.projectId}`)).packages;
  assert.equal(pkgs.length, 0);
  const st = json(await fourth.b.get(`/api/agents/market/exclusivity?project=${fourth.projectId}`)).exclusivity;
  assert.equal(st.taken, 3);
  assert.equal(st.mine, false);
});

test('isolation: another workspace\u2019s sale is a 404 at checkout, and an undeclared buyer buys as in Stage 3 with the reason stated', async () => {
  const seller = await tenant('txn-seller4@example.com');
  const buyer = await tenant('txn-buyer4@example.com', { trade: 'roofing', area: 'Richmond KY' });
  const stranger = await tenant('txn-stranger4@example.com');
  const cur = await curator('txn-curator4@example.com');
  const listing = await liveListing(seller, cur);
  const bought = await buyer.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${buyer.projectId}`, { project_id: buyer.projectId });
  const sale = json(bought).sale;
  const checkout = await stranger.b.post(`/api/agents/market/sales/${sale.id}/checkout?project=${stranger.projectId}`, {});
  assert.equal(checkout.statusCode, 404, checkout.body);
  assert.equal(json(checkout).error, 'sale_not_found');
  // The buyer themselves reaches the configuration gate, not a fake session.
  const own = await buyer.b.post(`/api/agents/market/sales/${sale.id}/checkout?project=${buyer.projectId}`, {});
  assert.equal(own.statusCode, 503, own.body);
  assert.equal(json(own).error, 'market_stripe_not_configured');
  // Undeclared pair: purchase proceeds (Stage 3 semantics) and says no seat was granted, and why.
  const plain = await stranger.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${stranger.projectId}`, { project_id: stranger.projectId });
  assert.equal(plain.statusCode, 201, plain.body);
  assert.deepEqual(json(plain).exclusivity, { granted: false, reason: 'pair_undeclared' });
});

test('pages: both shells render the payouts and exclusivity block with the flag on', async () => {
  const buyer = await tenant('txn-buyer5@example.com', { trade: 'roofing', area: 'Richmond KY' });
  const classic = await buyer.b.get(`/agents?project=${buyer.projectId}`);
  assert.equal(classic.statusCode, 200);
  assert.ok(classic.body.includes('id="al-market-txn"'), 'Classic page carries the txn block');
  assert.ok(classic.body.includes('Payout account'), 'Classic names the payout account state');
  const ros = await buyer.b.get(`/ros/agents?project=${buyer.projectId}`);
  assert.equal(ros.statusCode, 200);
  assert.ok(ros.body.includes('Payout account'), 'ROS page carries the payout state');
  assert.ok(ros.body.includes('seats taken'), 'ROS page carries the exclusivity count');
});
