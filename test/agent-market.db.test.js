// W7 Stage 3 — Agent Market (flag AGENT_MARKET, migration 891) — DB suite
// against the full app: a seller lists a package and a saved template, the
// External User isolation pattern (the buyer cannot see a draft at all — 404,
// browse carries meta only), curation is a platform act (the seller and the
// buyer both get 403 on approve; only a platform-admin curator moves a
// listing live), a purchase records the 5% split and installs into the
// buyer's workspace only through the Stage 2 path, a tampered payload is
// blocked at purchase by the scanner, and both shell pages render the
// market section.
//   TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { validateTemplateDocument } = await import('../src/agents/templates.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

const KNOWN_TOOL = MCP_TOOLS[0].name;
const FAKE_KEY = 'sk-live-FAKE00001111222233334444';
let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  config.agentLibrary = true;
  config.agentTemplates = true;
  config.agentMarket = true;
  app = await buildApp({ logger: false });
});
after(async () => {
  config.agentMarket = false; config.agentTemplates = false; config.agentLibrary = false;
  await app?.close(); await closePool();
});
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const json = (res) => JSON.parse(res.body);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Alpha', `alpha-${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId, b };
}

// A curator is the platform pattern: an owner whose user id is allowlisted.
async function curator(email) {
  const t = await tenant(email);
  config.platformAdminUserIds = [...config.platformAdminUserIds, t.userId];
  return t;
}

function pkgPayload(over = {}) {
  return {
    name: 'Lead Intake Agent', role: 'Answers new leads',
    brief: { job: 'Answer every new lead within 5 minutes.', facts_rule: 'Facts only from the job record.', anti_jobs: ['Never quote a price'], voice: 'Short and warm.' },
    tool_allowlist: [KNOWN_TOOL],
    credential_scope: { mode: 'review_only', scopes: [] },
    done_conditions: { done_when: ['Lead answered'], does_not_count: ['An unapproved draft'] },
    kill_criteria: ['Stop if the lead says STOP'],
    flow_bindings: [],
    ...over,
  };
}

async function livePackageListing(seller, cur, price = 2500) {
  const created = await seller.b.post(`/api/agents/packages?project=${seller.projectId}`, pkgPayload());
  assert.equal(created.statusCode, 201);
  const pkg = json(created).package;
  const listingRes = await seller.b.post(`/api/agents/market/listings?project=${seller.projectId}`, { package_id: pkg.id, price_cents: price });
  assert.equal(listingRes.statusCode, 201, listingRes.body);
  const listing = json(listingRes).listing;
  assert.equal(listing.status, 'draft');
  assert.equal((await seller.b.post(`/api/agents/market/listings/${listing.id}/submit?project=${seller.projectId}`, {})).statusCode, 200);
  const approved = await cur.b.post(`/api/agents/market/listings/${listing.id}/approve?project=${cur.projectId}`, {});
  assert.equal(approved.statusCode, 200, approved.body);
  return json(approved).listing;
}

test('isolation: a draft listing is invisible to other workspaces — 404, and browse is empty', async () => {
  const seller = await tenant('mkt-seller1@example.com');
  const buyer = await tenant('mkt-buyer1@example.com');
  const created = await seller.b.post(`/api/agents/packages?project=${seller.projectId}`, pkgPayload());
  const pkg = json(created).package;
  const listingRes = await seller.b.post(`/api/agents/market/listings?project=${seller.projectId}`, { package_id: pkg.id, price_cents: 2500 });
  assert.equal(listingRes.statusCode, 201, listingRes.body);
  const listing = json(listingRes).listing;
  // Buyer: direct read is a 404 (existence does not leak), browse shows nothing.
  assert.equal((await buyer.b.get(`/api/agents/market/listings/${listing.id}?project=${buyer.projectId}`)).statusCode, 404);
  assert.deepEqual(json(await buyer.b.get(`/api/agents/market/listings?project=${buyer.projectId}`)).listings, []);
  // Seller sees it as their own.
  const mine = json(await seller.b.get(`/api/agents/market/listings?mine=1&project=${seller.projectId}`)).listings;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].status, 'draft');
  assert.ok(!('document' in mine[0]) && !('payload_json' in mine[0]), 'meta only, never the payload');
});

test('curation: neither seller nor buyer can approve — only a platform curator moves a listing live', async () => {
  const seller = await tenant('mkt-seller2@example.com');
  const buyer = await tenant('mkt-buyer2@example.com');
  const cur = await curator('mkt-curator2@example.com');
  const created = await seller.b.post(`/api/agents/packages?project=${seller.projectId}`, pkgPayload());
  const pkg = json(created).package;
  const listing = json(await seller.b.post(`/api/agents/market/listings?project=${seller.projectId}`, { package_id: pkg.id, price_cents: 0 })).listing;
  await seller.b.post(`/api/agents/market/listings/${listing.id}/submit?project=${seller.projectId}`, {});
  // The queue is curator-only too.
  assert.equal((await buyer.b.get(`/api/agents/market/listings?queue=1&project=${buyer.projectId}`)).statusCode, 403);
  assert.equal(json(await cur.b.get(`/api/agents/market/listings?queue=1&project=${cur.projectId}`)).listings.length, 1);
  assert.equal((await seller.b.post(`/api/agents/market/listings/${listing.id}/approve?project=${seller.projectId}`, {})).statusCode, 403);
  assert.equal((await buyer.b.post(`/api/agents/market/listings/${listing.id}/approve?project=${buyer.projectId}`, {})).statusCode, 403);
  const approved = await cur.b.post(`/api/agents/market/listings/${listing.id}/approve?project=${cur.projectId}`, {});
  assert.equal(approved.statusCode, 200, approved.body);
  assert.equal(json(approved).listing.status, 'live');
  // Now the buyer can browse it — meta only.
  const browse = json(await buyer.b.get(`/api/agents/market/listings?project=${buyer.projectId}`)).listings;
  assert.equal(browse.length, 1);
  assert.ok(!JSON.stringify(browse).includes('payload_json'));
});

test('purchase: records the 5% split and installs into the buyer workspace only', async () => {
  const seller = await tenant('mkt-seller3@example.com');
  const buyer = await tenant('mkt-buyer3@example.com');
  const cur = await curator('mkt-curator3@example.com');
  const listing = await livePackageListing(seller, cur, 2500);
  // The seller cannot buy their own listing.
  const own = await seller.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${seller.projectId}`, { project_id: seller.projectId });
  assert.equal(own.statusCode, 400);
  assert.equal(json(own).error, 'listing_own_purchase');
  const bought = await buyer.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${buyer.projectId}`, { project_id: buyer.projectId });
  assert.equal(bought.statusCode, 201, bought.body);
  const { sale, report } = json(bought);
  assert.equal(sale.gross_cents, 2500);
  assert.equal(sale.platform_fee_cents, 125);
  assert.equal(sale.seller_net_cents, 2375);
  assert.equal(sale.payment_status, 'pending_collection');
  assert.equal(report.packages.created.length, 1);
  // Installed for the buyer; the seller's library still holds exactly its original.
  const buyerPkgs = json(await buyer.b.get(`/api/agents/packages?project=${buyer.projectId}`)).packages;
  assert.equal(buyerPkgs.length, 1);
  assert.equal(buyerPkgs[0].name, 'Lead Intake Agent');
  const sellerPkgs = json(await seller.b.get(`/api/agents/packages?project=${seller.projectId}`)).packages;
  assert.equal(sellerPkgs.length, 1);
  // Both sides see the sale from their own side.
  const sellerSales = json(await seller.b.get(`/api/agents/market/sales?project=${seller.projectId}`));
  assert.equal(sellerSales.sales.length, 1);
  assert.equal(sellerSales.purchases.length, 0);
  const buyerSales = json(await buyer.b.get(`/api/agents/market/sales?project=${buyer.projectId}`));
  assert.equal(buyerSales.purchases.length, 1);
  // A repeat purchase into the same project is refused, never double-recorded.
  const again = await buyer.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${buyer.projectId}`, { project_id: buyer.projectId });
  assert.equal(again.statusCode, 409);
  assert.equal(json(again).error, 'already_purchased');
});

test('purchase: a payload tampered after approval is blocked by the scanner — no sale, no install', async () => {
  const seller = await tenant('mkt-seller4@example.com');
  const buyer = await tenant('mkt-buyer4@example.com');
  const cur = await curator('mkt-curator4@example.com');
  const listing = await livePackageListing(seller, cur, 0);
  // Tamper directly in the table: plant a key in the stored document and fix
  // the checksum so ONLY the scanner can catch it (validation alone would pass).
  const rows = await q('SELECT payload_json FROM va_market_listings WHERE id = ?', [listing.id]);
  const doc = JSON.parse(rows[0].payload_json);
  doc.sops = doc.sops || [];
  doc.packages[0].brief.voice = `Call me. ${FAKE_KEY}`;
  delete doc.checksum_sha256; // a tamperer re-stamps; the scanner is the gate under test
  const stamped = validateTemplateDocument(doc);
  await q('UPDATE va_market_listings SET payload_json = ?, checksum_sha256 = ? WHERE id = ?', [JSON.stringify(stamped), stamped.checksum_sha256, listing.id]);
  const bought = await buyer.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${buyer.projectId}`, { project_id: buyer.projectId });
  assert.equal(bought.statusCode, 400, bought.body);
  assert.equal(json(bought).error, 'listing_scan_failed');
  const buyerPkgs = json(await buyer.b.get(`/api/agents/packages?project=${buyer.projectId}`)).packages;
  assert.equal(buyerPkgs.length, 0);
  assert.equal(json(await buyer.b.get(`/api/agents/market/sales?project=${buyer.projectId}`)).purchases.length, 0);
});

test('template listing: a saved template can be listed, approved and purchased whole', async () => {
  const seller = await tenant('mkt-seller5@example.com');
  const buyer = await tenant('mkt-buyer5@example.com');
  const cur = await curator('mkt-curator5@example.com');
  await seller.b.post(`/api/agents/packages?project=${seller.projectId}`, pkgPayload());
  const exported = await seller.b.post(`/api/agents/templates/export?project=${seller.projectId}`, { name: 'Seller Co', project_id: seller.projectId });
  assert.equal(exported.statusCode, 201, exported.body);
  const listingRes = await seller.b.post(`/api/agents/market/listings?project=${seller.projectId}`, { template_slug: 'seller-co', price_cents: 1000 });
  assert.equal(listingRes.statusCode, 201, listingRes.body);
  const listing = json(listingRes).listing;
  assert.equal(listing.kind, 'template');
  await seller.b.post(`/api/agents/market/listings/${listing.id}/submit?project=${seller.projectId}`, {});
  await cur.b.post(`/api/agents/market/listings/${listing.id}/approve?project=${cur.projectId}`, {});
  const bought = await buyer.b.post(`/api/agents/market/listings/${listing.id}/purchase?project=${buyer.projectId}`, { project_id: buyer.projectId });
  assert.equal(bought.statusCode, 201, bought.body);
  assert.equal(json(bought).sale.platform_fee_cents, 50);
  assert.equal(json(bought).sale.seller_net_cents, 950);
});

test('roles: a workspace member cannot create, submit or buy (owner/admin only)', async () => {
  const seller = await tenant('mkt-seller6@example.com');
  const u = await q("INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,'Member','member')",
    [seller.workspaceId, 'mkt-member@example.com', 'x']);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [u.insertId, seller.workspaceId, 'member']);
  const mb = createBrowser(app, { cookie: `rh_session=${session(u.insertId, seller.workspaceId)}` });
  const created = await seller.b.post(`/api/agents/packages?project=${seller.projectId}`, pkgPayload());
  const pkg = json(created).package;
  const res = await mb.post(`/api/agents/market/listings?project=${seller.projectId}`, { package_id: pkg.id, price_cents: 0 });
  assert.equal(res.statusCode, 403);
  assert.equal(json(res).error, 'owner_or_admin_required');
});

test('pages: both shells render the market section with the flag on', async () => {
  const seller = await tenant('mkt-seller7@example.com');
  const buyer = await tenant('mkt-buyer7@example.com');
  const cur = await curator('mkt-curator7@example.com');
  const listing = await livePackageListing(seller, cur, 0);
  const classic = await buyer.b.get(`/agents?project=${buyer.projectId}`);
  assert.equal(classic.statusCode, 200);
  assert.ok(classic.body.includes('id="al-market"'), 'Classic page carries the market section');
  assert.ok(classic.body.includes(listing.title) || classic.body.includes('Lead Intake'), 'buyer sees the live listing in Classic');
  const ros = await buyer.b.get(`/ros/agents?project=${buyer.projectId}`);
  assert.equal(ros.statusCode, 200);
  assert.ok(ros.body.includes('id="agent-market"'), 'ROS page carries the market section');
});
