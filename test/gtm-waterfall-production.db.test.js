// GTM Executors Phase 1 — REGRESSION: the waterfall wired the way
// production wires it. src/ros/gtm-harness-routes.js and
// src/tools/gtm-harness.js feed runWaterfall() with listContacts()
// output and productionAdapters(). The Phase 1 sandbox suite injects
// fixture adapters fed with hand-built contact objects, so it never
// proved the production seam: listContacts() selected only
// id/name/email/phone/company, while the production adapters
// dereference contact.city + contact.state (DataForSEO tier,
// waterfall-adapters.js) and contact.website (Firecrawl tier). As
// wired, a live run called NEITHER provider and recorded every
// contact as a terminal 'miss' in the exactly-once claim ledger.
//
// This suite stubs ONLY the transport boundary (global fetch) and the
// provider credentials, and runs the real listContacts + the real
// productionAdapters end to end. crm_contacts carries city/state
// (migration 105); a contact's website lives on its Lead Builder
// record (lead_records.website, migration 917, linked by
// crm_contact_id) — the shape the 194 pushed prospects actually have.
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_waterfallfix
//     node scripts/quiet.mjs -- node --test test/gtm-waterfall-production.db.test.js
process.env.DATAFORSEO_LOGIN = process.env.DATAFORSEO_LOGIN || 'test-login';
process.env.DATAFORSEO_PASSWORD = process.env.DATAFORSEO_PASSWORD || 'test-password';
process.env.FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY || 'test-firecrawl-key';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const waterfall = await import('../src/gtm/waterfall.js');
const { productionAdapters } = await import('../src/gtm/waterfall-adapters.js');

const S = { workspaceId: 9907, projectId: 22, userId: 7 }; // Project 22 = the sandbox tenant

// --- transport stub: the ONLY stub in this suite -------------------
const httpCalls = [];
const realFetch = globalThis.fetch;
async function stubFetch(url, opts = {}) {
  const u = String(url);
  if (u.startsWith('https://api.dataforseo.com/')) {
    const tasks = JSON.parse(opts.body || '[]');
    const kw = String(tasks[0]?.keyword || '');
    httpCalls.push({ provider: 'dataforseo', keyword: kw, location: String(tasks[0]?.location_name || '') });
    const items = kw.includes('Alpha')
      ? [{ title: 'Alpha Roofing', url: 'https://alpha.example', domain: 'alpha.example', rating: { value: 4.8, votes_count: 41 }, address: '100 Main St, Lexington, KY', phone: '(859) 555-0101' }]
      : [{ title: 'Unrelated Bakery', url: 'https://bakery.example', rating: { value: 4.1, votes_count: 9 } }];
    const payload = { status_code: 20000, status_message: 'Ok.', cost: 0.003, tasks: [{ status_code: 20000, status_message: 'Ok.', cost: 0.003, result: [{ items }] }] };
    return { ok: true, status: 200, json: async () => payload };
  }
  if (u.startsWith('https://api.firecrawl.dev/')) {
    const body = JSON.parse(opts.body || '{}');
    httpCalls.push({ provider: 'firecrawl', url: String(body.url || '') });
    return { ok: true, status: 200, json: async () => ({ success: true, data: { html: '<html><body>Reach us at owner@beta.example or (859) 555-0102</body></html>', metadata: { statusCode: 200, sourceURL: body.url } } }) };
  }
  throw new Error(`unstubbed fetch in waterfall production test: ${u}`);
}

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
  globalThis.fetch = stubFetch;
});
after(async () => { globalThis.fetch = realFetch; await closePool(); });

// Seed in the production shape: contact row (with city/state), the
// 'lead-builder' tag listContacts lists by, and — when a website is
// given — the lead_records row Lead Builder's push links to it.
async function seedPushedContact(scope, { name, phone = '', company = '', city = '', state = '', website = null }) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company, city, state) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, name, null, phone, company, city, state]);
  const id = Number(r.insertId);
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, id, 'lead-builder']);
  if (website != null) {
    await q('INSERT INTO lead_records (run_id, campaign_id, workspace_id, project_id, name, phone, website, crm_contact_id) VALUES (?,?,?,?,?,?,?,?)',
      [1, 1, scope.workspaceId, scope.projectId, name, phone, website, id]);
  }
  return id;
}

let rows;
test('setup: two pushed prospects, fully fielded the way the adapters need', async () => {
  await seedPushedContact(S, { name: 'Alpha Owner', phone: '(859) 555-0101', company: 'Alpha Roofing', city: 'Lexington', state: 'KY', website: 'https://alpha.example' });
  await seedPushedContact(S, { name: 'Beta Owner', phone: '(859) 555-0102', company: 'Beta Gutters', city: 'Richmond', state: 'KY', website: 'https://beta.example' });
  rows = await waterfall.listContacts(S);
  assert.equal(rows.length, 2);
});

test('listContacts output carries every field the production adapters dereference', () => {
  const alpha = rows.find((r) => r.company === 'Alpha Roofing');
  const beta = rows.find((r) => r.company === 'Beta Gutters');
  assert.equal(alpha.city, 'Lexington'); assert.equal(alpha.state, 'KY');
  assert.equal(alpha.website, 'https://alpha.example');
  assert.equal(beta.city, 'Richmond'); assert.equal(beta.state, 'KY');
  assert.equal(beta.website, 'https://beta.example');
});

test('production wiring: both adapter tiers are REACHED — DataForSEO hits Alpha, Firecrawl rescues Beta, no poisoned miss', async () => {
  const out = await waterfall.runWaterfall(S, {
    contacts: rows, capCents: 25, adapters: productionAdapters({ workspaceId: S.workspaceId }),
  });
  assert.equal(out.processed, 2);
  const dfs = httpCalls.filter((c) => c.provider === 'dataforseo');
  const fc = httpCalls.filter((c) => c.provider === 'firecrawl');
  assert.equal(dfs.length, 2, 'DataForSEO HTTP was called for both contacts');
  assert.ok(dfs.some((c) => c.keyword === 'Alpha Roofing' && c.location.includes('Lexington')), 'Alpha searched with its city/state as the location');
  assert.ok(dfs.some((c) => c.keyword === 'Beta Gutters' && c.location.includes('Richmond')), 'Beta searched with its city/state as the location');
  assert.equal(fc.length, 1, 'Firecrawl HTTP fired exactly once — for the contact DataForSEO missed');
  assert.ok(fc[0].url.includes('beta.example'), 'Firecrawl scraped the website listContacts supplied');

  const byKey = new Map(out.claims.map((c) => [c.claimKey, c]));
  const a = byKey.get('+18595550101');
  assert.equal(a.status, 'done'); assert.equal(a.source, 'dataforseo'); assert.equal(a.costMicro, 3000);
  assert.equal(a.result.website, 'https://alpha.example');
  const b = byKey.get('+18595550102');
  assert.equal(b.status, 'done'); assert.equal(b.source, 'firecrawl'); assert.equal(b.costMicro, 3000 + 1000);
  assert.deepEqual(b.result.trail.map((t) => [t.tier, t.hit]), [['dataforseo', false], ['firecrawl', true]]);
  assert.ok(out.claims.every((c) => c.status !== 'miss'), 'no contact was recorded as a miss');
  assert.equal(out.costMicro, 3000 + 4000);
});

test('the genuine miss still records a miss: a contact with no location and no website is skipped by both tiers, ledger intact', async () => {
  const S2 = { workspaceId: 9908, projectId: 22, userId: 7 };
  await seedPushedContact(S2, { name: 'Nowhere Owner', phone: '(859) 555-0199', company: 'Nowhere LLC' });
  const rows2 = await waterfall.listContacts(S2);
  assert.equal(rows2.length, 1);
  const callsBefore = httpCalls.length;
  const out = await waterfall.runWaterfall(S2, {
    contacts: rows2, capCents: 25, adapters: productionAdapters({ workspaceId: S2.workspaceId }),
  });
  assert.equal(out.processed, 1);
  assert.equal(out.claims[0].status, 'miss');
  assert.equal(out.claims[0].costMicro, 0);
  assert.equal(httpCalls.length, callsBefore, 'no provider HTTP for a contact the adapters genuinely cannot enrich');
  const again = await waterfall.runWaterfall(S2, {
    contacts: rows2, capCents: 25, adapters: productionAdapters({ workspaceId: S2.workspaceId }),
  });
  assert.equal(again.processed, 0);
  assert.equal(again.skippedDone, 1, 'the miss is terminal in the ledger — exactly-once still holds');
});
