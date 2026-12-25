// Harness Stage 8 — Market Transactability, flag-off parity
// (HARNESS_MARKET_TXN unset, AGENT_MARKET on): Stage 3 behavior is exact —
// no txn routes exist, neither shell renders a payouts/exclusivity block,
// a purchase records no exclusivity row and carries no exclusivity field,
// and the market works exactly as it did before Stage 8.
//   TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { marketTxnEnabled } = await import('../src/agents/market-txn.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

const KNOWN_TOOL = MCP_TOOLS[0].name;
let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  config.agentLibrary = true;
  config.agentTemplates = true;
  config.agentMarket = true;
  config.harness.marketTxn = false;
  app = await buildApp({ logger: false });
});
after(async () => {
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

test('flag is off and stays off', () => {
  assert.equal(config.harness.marketTxn, false);
  assert.equal(marketTxnEnabled(), false);
});

test('no txn routes exist and neither shell shows a payouts block', async () => {
  const t = await tenant('txnoff@example.com', { trade: 'roofing', area: 'Richmond KY' });
  assert.equal((await t.b.get(`/api/agents/market/connect?project=${t.projectId}`)).statusCode, 404);
  assert.equal((await t.b.post(`/api/agents/market/connect/onboard?project=${t.projectId}`, {})).statusCode, 404);
  assert.equal((await t.b.get(`/api/agents/market/exclusivity?project=${t.projectId}`)).statusCode, 404);
  assert.equal((await t.b.post(`/api/agents/market/sales/1/checkout?project=${t.projectId}`, {})).statusCode, 404);
  const hook = await app.inject({
    method: 'POST', url: '/api/agents/market/webhooks/stripe',
    headers: { 'content-type': 'application/json' }, payload: '{}',
  });
  assert.equal(hook.statusCode, 404);
  const classic = await t.b.get(`/agents?project=${t.projectId}`);
  assert.equal(classic.statusCode, 200);
  assert.ok(classic.body.includes('id="al-market"'), 'the Stage 3 market section is untouched');
  assert.ok(!classic.body.includes('id="al-market-txn"'), 'Classic page has no txn block with the flag off');
  const ros = await t.b.get(`/ros/agents?project=${t.projectId}`);
  assert.equal(ros.statusCode, 200);
  assert.ok(!ros.body.includes('Payout account'), 'ROS page has no payout block with the flag off');
});

test('a purchase is exactly Stage 3: pending_collection, no exclusivity field, no ledger row', async () => {
  const seller = await tenant('txnoff-seller@example.com');
  const buyer = await tenant('txnoff-buyer@example.com', { trade: 'roofing', area: 'Richmond KY' });
  const cur = await tenant('txnoff-curator@example.com');
  config.platformAdminUserIds = [...config.platformAdminUserIds, cur.userId];
  const created = await seller.b.post(`/api/agents/packages?project=${seller.projectId}`, {
    name: 'Lead Intake Agent', role: 'Answers new leads',
    brief: { job: 'Answer every new lead within 5 minutes.', facts_rule: 'Facts only from the job record.', anti_jobs: [], voice: 'Short and warm.' },
    tool_allowlist: [KNOWN_TOOL],
    credential_scope: { mode: 'review_only', scopes: [] },
    done_conditions: { done_when: ['Lead answered'], does_not_count: ['An unapproved draft'] },
    kill_criteria: [], flow_bindings: [],
  });
  assert.equal(created.statusCode, 201, created.body);
  const pkg = json(created).package;
  const listing = json(await seller.b.post(`/api/agents/market/listings?project=${seller.projectId}`, { package_id: pkg.id, price_cents: 2500 })).listing;
  await seller.b.post(`/api/agents/market/listings/${listing.id}/submit?project=${seller.projectId}`, {});
  await cur.b.post(`/api/agents/market/listings/${listing.id}/approve?project=${cur.projectId}`, {});
  const bought = await buyer.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${buyer.projectId}`, { project_id: buyer.projectId });
  assert.equal(bought.statusCode, 201, bought.body);
  const out = json(bought);
  assert.equal(out.sale.payment_status, 'pending_collection');
  assert.ok(!('exclusivity' in out), 'no exclusivity field rides a Stage 3 purchase');
  const rows = await q('SELECT * FROM va_market_exclusivity WHERE workspace_id = ?', [buyer.workspaceId]);
  assert.equal(rows.length, 0);
});
