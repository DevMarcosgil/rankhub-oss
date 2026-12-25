// W7 Stage 3 — Agent Market (flag AGENT_MARKET, migration 891) — pure suite:
// the 5% split math (Marcos's Dec 16, 2026 terms: sellers set their own price,
// the platform takes 5%, the split is recorded on every sale), the single-
// package document filter (a package listing is a Stage 2 template document
// with exactly that package's closure in it), the listing state machine
// (draft → pending → live is a CURATOR act, never the seller's), the scanner
// gate at create (a listing carrying a secret is never stored), cross-
// workspace isolation (another workspace's draft is invisible, browse carries
// meta only — never the payload), and purchase (scan re-checked at install,
// the artifact installs into the BUYER's workspace only through the Stage 2
// install path, self-purchase refused, one sale per listing+project).
// No database:
//   node --test test/agent-market.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MARKET_PLATFORM_FEE_PERCENT, splitPrice, filterDocumentToPackage, createMarketStore, listingMeta,
} from '../src/agents/market.js';
import {
  TEMPLATE_FORMAT, TEMPLATE_FORMAT_VERSION, validateTemplateDocument, scanTemplatePayload,
} from '../src/agents/templates.js';
import { createAgentLibraryStore } from '../src/agents/library.js';
import { createFlowStore } from '../src/flows/flow-store.js';
import { MCP_TOOLS } from '../src/api/mcp-tools.js';

const KNOWN_TOOL = MCP_TOOLS[0].name;
const FAKE_KEY = 'sk-live-FAKE00001111222233334444';

function pkgEntry(over = {}) {
  return {
    slug: 'lead-intake', name: 'Lead Intake', kind: 'agent', role: 'Answers leads',
    brief: { job: 'Answer every new lead.', facts_rule: 'Facts from the record only.', anti_jobs: ['Never quote a price'], voice: 'Short and warm.' },
    tool_allowlist: [KNOWN_TOOL],
    approval_policy: { approver: 'owner', reserved_always: ['delete', 'spend', 'send', 'credentials', 'legal'], approval_required_for: [], delegation_scope: '' },
    credential_scope: { mode: 'review_only', scopes: [], note: '' },
    done_conditions: { done_when: ['Lead answered'], does_not_count: ['An unapproved draft'] },
    kill_criteria: ['Stop if the lead says STOP'],
    budget_cap_cents: null,
    flow_bindings: [{ flow_slug: 'new-lead-nurture', label: 'Nurture' }],
    sop_bindings: [{ ref: 'lead-intake', reason: 'The intake script' }],
    team: null,
    ...over,
  };
}

function fullDoc(over = {}) {
  return {
    format: TEMPLATE_FORMAT, format_version: TEMPLATE_FORMAT_VERSION,
    slug: 'acme-co', name: 'Acme Co', description: 'A whole company.',
    packages: [
      pkgEntry(),
      pkgEntry({ slug: 'review-asker', name: 'Review Asker', role: 'Asks for reviews', flow_bindings: [], sop_bindings: [] }),
      pkgEntry({
        slug: 'front-office', name: 'Front Office', kind: 'team', role: 'The front office', flow_bindings: [], sop_bindings: [],
        team: { boss: 'lead-intake', members: [
          { package: 'lead-intake', stage: 1, sends_to: ['review-asker'], receives_from: [] },
          { package: 'review-asker', stage: 2, sends_to: [], receives_from: ['lead-intake'] },
        ] },
      }),
      pkgEntry({ slug: 'unrelated', name: 'Unrelated', role: 'Not part of the sale', flow_bindings: [], sop_bindings: [] }),
    ],
    flows: [
      { slug: 'new-lead-nurture', name: 'New Lead Nurture', description: '', trigger_kind: 'manual', trigger_event_key: null, schedule_cron: null, graph: { nodes: [], connections: {} }, settings: {} },
      { slug: 'other-flow', name: 'Other Flow', description: '', trigger_kind: 'manual', trigger_event_key: null, schedule_cron: null, graph: { nodes: [], connections: {} }, settings: {} },
    ],
    sops: [
      { slug: 'lead-intake', title: 'Lead Intake', description: '', body_md: 'Answer fast.', references: [] },
      { slug: 'other-sop', title: 'Other SOP', description: '', body_md: 'Unrelated.', references: [] },
    ],
    ...over,
  };
}

// ---------------------------------------------------------------- split math
test('split: the platform take is 5% (Marcos, Dec 16 2026) and every split sums to the gross', () => {
  assert.equal(MARKET_PLATFORM_FEE_PERCENT, 5);
  assert.deepEqual(splitPrice(0), { gross_cents: 0, platform_fee_cents: 0, seller_net_cents: 0 });
  assert.deepEqual(splitPrice(100), { gross_cents: 100, platform_fee_cents: 5, seller_net_cents: 95 });
  assert.deepEqual(splitPrice(2500), { gross_cents: 2500, platform_fee_cents: 125, seller_net_cents: 2375 });
  assert.deepEqual(splitPrice(1999), { gross_cents: 1999, platform_fee_cents: 100, seller_net_cents: 1899 });
  assert.deepEqual(splitPrice(1), { gross_cents: 1, platform_fee_cents: 0, seller_net_cents: 1 });
  for (const gross of [3, 7, 10, 33, 999, 123456]) {
    const s = splitPrice(gross);
    assert.equal(s.platform_fee_cents + s.seller_net_cents, gross, `split of ${gross} must sum`);
    assert.ok(Number.isInteger(s.platform_fee_cents) && Number.isInteger(s.seller_net_cents));
  }
});

test('split: a non-integer or negative price is refused, never rounded into existence', () => {
  assert.throws(() => splitPrice(-1), /price/i);
  assert.throws(() => splitPrice(10.5), /price/i);
  assert.throws(() => splitPrice('100'), /price/i);
});

// ---------------------------------------------------------------- doc filter
test('filter: a single agent package keeps only its bound flows and SOPs', () => {
  const filtered = filterDocumentToPackage(fullDoc(), 'lead-intake');
  const doc = validateTemplateDocument(filtered);
  assert.deepEqual(doc.packages.map((p) => p.slug), ['lead-intake']);
  assert.deepEqual(doc.flows.map((f) => f.slug), ['new-lead-nurture']);
  assert.deepEqual(doc.sops.map((s) => s.slug), ['lead-intake']);
  assert.equal(scanTemplatePayload(doc).ok, true);
});

test('filter: a team package keeps its whole closure — members, their flows and SOPs', () => {
  const filtered = filterDocumentToPackage(fullDoc(), 'front-office');
  const doc = validateTemplateDocument(filtered);
  assert.deepEqual(doc.packages.map((p) => p.slug).sort(), ['front-office', 'lead-intake', 'review-asker']);
  assert.deepEqual(doc.flows.map((f) => f.slug), ['new-lead-nurture']);
  assert.equal(doc.packages.find((p) => p.kind === 'team').team.boss, 'lead-intake');
});

test('filter: an unknown package slug is refused', () => {
  assert.throws(() => filterDocumentToPackage(fullDoc(), 'ghost'), /not.*in this template|package_not_in_document/i);
});

// ---------------------------------------------------------------- store + states
const SELLER = { workspaceId: 1, projectId: 11, userId: 10 };
const BUYER = { workspaceId: 2, projectId: 22, userId: 20 };

function seededStores() {
  const flowStore = createFlowStore({ inMemory: true });
  const libraryStore = createAgentLibraryStore({ inMemory: true, flowStore });
  return { flowStore, libraryStore };
}

async function draftListing(store, over = {}) {
  return store.createListing(SELLER, {
    kind: 'template', title: 'Acme Co', description: 'A whole company.', price_cents: 2500,
    document: validateTemplateDocument(fullDoc()), ...over,
  });
}

test('create: a listing starts as a draft in the seller workspace, meta carries no payload', async () => {
  const store = createMarketStore({ inMemory: true });
  const listing = await draftListing(store);
  assert.equal(listing.status, 'draft');
  assert.equal(listing.seller_workspace_id, 1);
  assert.equal(listing.price_cents, 2500);
  assert.equal(listing.counts.packages, 4);
  assert.ok(!('document' in listing) && !('payload' in listing), 'browse/meta never carries the artifact');
  assert.equal(listingMeta(listing).slug, listing.slug);
});

test('create: a document carrying a planted secret is refused by the scanner and never stored', async () => {
  const store = createMarketStore({ inMemory: true });
  const doc = fullDoc();
  doc.sops[0].body_md = `Use this key: ${FAKE_KEY}`;
  await assert.rejects(
    () => store.createListing(SELLER, { kind: 'template', title: 'Poisoned', price_cents: 0, document: validateTemplateDocument(doc) }),
    /scan/i,
  );
  assert.equal((await store.listOwnListings(SELLER)).length, 0);
});

test('create: a negative or fractional price is refused', async () => {
  const store = createMarketStore({ inMemory: true });
  await assert.rejects(() => draftListing(store, { price_cents: -5 }), /price/i);
  await assert.rejects(() => draftListing(store, { price_cents: 10.5 }), /price/i);
});

test('states: draft → pending is the seller\u2019s; pending → live is not a store path the seller controls', async () => {
  const store = createMarketStore({ inMemory: true });
  const listing = await draftListing(store);
  // Approving a draft (never submitted) is refused — curation starts at pending.
  await assert.rejects(() => store.approveListing(listing.id), /pending/i);
  const pending = await store.submitListing(SELLER, listing.id);
  assert.equal(pending.status, 'pending');
  // Another workspace cannot submit, edit or retire the seller's listing — it is a 404 there.
  assert.equal(await store.getOwnListing(BUYER, listing.id), null);
  await assert.rejects(() => store.submitListing(BUYER, listing.id), /not found/i);
  await assert.rejects(() => store.updateListing(BUYER, listing.id, { price_cents: 1 }), /not found/i);
  await assert.rejects(() => store.retireListing(BUYER, listing.id), /not found/i);
  // The curator paths move it: reject returns it to the seller with a reason.
  const rejected = await store.rejectListing(listing.id, 'Needs a clearer description');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.reject_reason, 'Needs a clearer description');
  const again = await store.submitListing(SELLER, listing.id);
  assert.equal(again.status, 'pending');
  const live = await store.approveListing(listing.id);
  assert.equal(live.status, 'live');
  assert.ok(live.live_at);
});

test('edit: price/title edits are allowed while not live, refused once live', async () => {
  const store = createMarketStore({ inMemory: true });
  const listing = await draftListing(store);
  const edited = await store.updateListing(SELLER, listing.id, { price_cents: 3000, title: 'Acme Co v2' });
  assert.equal(edited.price_cents, 3000);
  await store.submitListing(SELLER, listing.id);
  await store.approveListing(listing.id);
  await assert.rejects(() => store.updateListing(SELLER, listing.id, { price_cents: 1 }), /live/i);
});

test('browse: live listings are visible to every workspace as meta only; drafts and pendings are invisible', async () => {
  const store = createMarketStore({ inMemory: true });
  const a = await draftListing(store, { title: 'Draft One' });
  const b = await draftListing(store, { title: 'Live One' });
  await store.submitListing(SELLER, b.id);
  await store.approveListing(b.id);
  const browse = await store.listLiveListings();
  assert.deepEqual(browse.map((l) => l.id), [b.id]);
  assert.ok(!('document' in browse[0]) && !('payload_json' in browse[0]));
  assert.equal(await store.getLiveListing(a.id), null);
  assert.equal((await store.getLiveListing(b.id)).title, 'Live One');
  // The curation queue is pending only.
  const c = await draftListing(store, { title: 'Waiting' });
  await store.submitListing(SELLER, c.id);
  assert.deepEqual((await store.listPendingListings()).map((l) => l.id), [c.id]);
});

// ---------------------------------------------------------------- purchase
const noSops = { sopExists: async () => false, sopPublish: async (ws, pid, draft) => ({ slug: draft.slug }) };

async function liveListing(store, over = {}) {
  const listing = await draftListing(store, over);
  await store.submitListing(SELLER, listing.id);
  await store.approveListing(listing.id);
  return listing;
}

test('purchase: installs into the buyer workspace only and records the 5% split on the sale', async () => {
  const stores = seededStores();
  const store = createMarketStore({ inMemory: true });
  const listing = await liveListing(store);
  const { sale, report } = await store.purchaseListing({
    buyerScope: BUYER, listingId: listing.id, ...stores, ...noSops,
  });
  assert.deepEqual(report.errors, []);
  assert.equal(report.packages.created.length, 4);
  assert.equal(sale.gross_cents, 2500);
  assert.equal(sale.platform_fee_cents, 125);
  assert.equal(sale.seller_net_cents, 2375);
  assert.equal(sale.seller_workspace_id, 1);
  assert.equal(sale.buyer_workspace_id, 2);
  assert.equal(sale.payment_status, 'pending_collection');
  // Buyer owns the installed copies; the seller's library is untouched.
  const buyerPkgs = await stores.libraryStore.listPackages({ workspaceId: 2, userId: 20 }, { includeRetired: true });
  assert.equal(buyerPkgs.length, 4);
  assert.ok(buyerPkgs.every((p) => p.author_workspace_id === 2));
  const sellerPkgs = await stores.libraryStore.listPackages({ workspaceId: 1, userId: 10 }, { includeRetired: true });
  assert.equal(sellerPkgs.length, 0);
  // Both sides can see the sale from their own side only.
  assert.equal((await store.listSalesForSeller(SELLER)).length, 1);
  assert.equal((await store.listPurchasesForBuyer(BUYER)).length, 1);
  assert.equal((await store.listSalesForSeller(BUYER)).length, 0);
  assert.equal((await store.listPurchasesForBuyer(SELLER)).length, 0);
});

test('purchase: a free listing records a zero split and a free payment status', async () => {
  const stores = seededStores();
  const store = createMarketStore({ inMemory: true });
  const listing = await liveListing(store, { price_cents: 0 });
  const { sale } = await store.purchaseListing({ buyerScope: BUYER, listingId: listing.id, ...stores, ...noSops });
  assert.deepEqual(
    { g: sale.gross_cents, f: sale.platform_fee_cents, n: sale.seller_net_cents, p: sale.payment_status },
    { g: 0, f: 0, n: 0, p: 'free' },
  );
});

test('purchase: refused for a non-live listing, for the seller buying their own, and twice into the same project', async () => {
  const stores = seededStores();
  const store = createMarketStore({ inMemory: true });
  const draft = await draftListing(store);
  await assert.rejects(
    () => store.purchaseListing({ buyerScope: BUYER, listingId: draft.id, ...stores, ...noSops }),
    /live/i,
  );
  const listing = await liveListing(store);
  await assert.rejects(
    () => store.purchaseListing({ buyerScope: SELLER, listingId: listing.id, ...stores, ...noSops }),
    /own/i,
  );
  await store.purchaseListing({ buyerScope: BUYER, listingId: listing.id, ...stores, ...noSops });
  await assert.rejects(
    () => store.purchaseListing({ buyerScope: BUYER, listingId: listing.id, ...stores, ...noSops }),
    /already/i,
  );
  // A different project in the buyer's workspace is a new, legitimate install.
  const other = await store.purchaseListing({
    buyerScope: { ...BUYER, projectId: 23 }, listingId: listing.id, ...stores, ...noSops,
  });
  assert.ok(other.sale.id);
});

test('purchase: the install report lands on the sale record — nothing is silent', async () => {
  const stores = seededStores();
  const store = createMarketStore({ inMemory: true });
  const listing = await liveListing(store);
  const { sale } = await store.purchaseListing({ buyerScope: BUYER, listingId: listing.id, ...stores, ...noSops });
  assert.ok(sale.install_report);
  assert.equal(sale.install_report.packages.created.length, 4);
  const recorded = (await store.listPurchasesForBuyer(BUYER))[0];
  assert.equal(recorded.install_report.packages.created.length, 4);
});
