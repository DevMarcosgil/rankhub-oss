// GTM Executors Phase 1 — the enrichment waterfall (D8/D9/D10): the
// sandbox run. Scope is project 22 — the sandbox tenant's number — in a
// throwaway test database; the real Project 22 is never touched (no
// deploy, no production writes in this build). Adapters are fixtures
// with DataForSEO/Firecrawl-shaped prices, so the costed log is exact.
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_runners
//     node scripts/quiet.mjs -- node --test test/gtm-waterfall.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const waterfall = await import('../src/gtm/waterfall.js');
const runnerStore = await import('../src/gtm/runner-store.js');

const S = { workspaceId: 9901, projectId: 22, userId: 7 }; // Project 22 = the sandbox tenant

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
});
after(async () => { await closePool(); });

async function seedContact(scope, { name, phone = '', email = null, company = '' }) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company) VALUES (?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, name, email, phone, company]);
  return { id: Number(r.insertId), name, phone, email, company };
}

function fixtureAdapters(calls) {
  return {
    dataforseo: {
      priceMicro: 3000,
      enrich: async (c) => {
        calls.dfs += 1;
        if (c.company === 'Ghost Co') return { hit: false, costMicro: 3000, data: {} };
        return { hit: true, costMicro: 3000, data: { website: 'https://alpha.example', rating: 4.8, reviews: 41 } };
      },
    },
    firecrawl: {
      priceMicro: 1000,
      enrich: async (c) => { calls.fc += 1; return { hit: true, costMicro: 1000, data: { emails: ['owner@ghost.example'] } }; },
    },
  };
}

let list;
test('setup: the sandbox list (3 prospects, Lead Builder shape)', async () => {
  list = [
    await seedContact(S, { name: 'Alpha Owner', phone: '(859) 555-0101', company: 'Alpha Roofing' }),
    await seedContact(S, { name: 'Ghost Owner', phone: '(859) 555-0102', company: 'Ghost Co' }),
    await seedContact(S, { name: 'Charlie Owner', email: 'owner@charlie.example', company: 'Charlie LLC' }),
  ];
  assert.equal(list.length, 3);
});

test('D10 sandbox run: complete costed log — tier 1 hits, tier 2 rescues the miss, totals reconcile to the micro', async () => {
  const calls = { dfs: 0, fc: 0 };
  const out = await waterfall.runWaterfall(S, { contacts: list, capCents: 25, adapters: fixtureAdapters(calls) });
  assert.equal(out.processed, 3);
  assert.equal(out.skippedDone, 0);
  assert.equal(calls.dfs, 3);
  assert.equal(calls.fc, 1, 'Firecrawl fires only for the contact DataForSEO missed');
  assert.equal(out.costMicro, 3000 + 4000 + 3000);
  const byKey = new Map(out.claims.map((c) => [c.claimKey, c]));
  const a = byKey.get('+18595550101');
  assert.equal(a.status, 'done'); assert.equal(a.source, 'dataforseo'); assert.equal(a.costMicro, 3000);
  assert.equal(a.result.rating, 4.8);
  const b = byKey.get('+18595550102');
  assert.equal(b.status, 'done'); assert.equal(b.source, 'firecrawl'); assert.equal(b.costMicro, 4000);
  assert.deepEqual(b.result.trail.map((t) => [t.tier, t.hit]), [['dataforseo', false], ['firecrawl', true]]);
  const c = byKey.get('owner@charlie.example');
  assert.equal(c.status, 'done'); assert.equal(c.costMicro, 3000);
  assert.equal(out.run.costMicro, out.claims.reduce((n, x) => n + x.costMicro, 0), 'run total = sum of the claim log');
  assert.equal(out.run.status, 'done');
});

test('D9 exactly-once: the re-run processes zero completed contacts and spends nothing', async () => {
  const calls = { dfs: 0, fc: 0 };
  const out = await waterfall.runWaterfall(S, { contacts: list, capCents: 25, adapters: fixtureAdapters(calls) });
  assert.equal(out.processed, 0);
  assert.equal(out.skippedDone, 3);
  assert.equal(out.costMicro, 0);
  assert.equal(calls.dfs + calls.fc, 0, 'no adapter was called for a completed contact');
});

test('cap: a tier priced over the per-contact cap is never called; the claim records capped', async () => {
  const S2 = { workspaceId: 9903, projectId: 9902, userId: 7 };
  const d = await seedContact(S2, { name: 'Pricey', phone: '(859) 555-0199', company: 'Pricey Co' });
  const calls = { dfs: 0, fc: 0 };
  const pricey = {
    dataforseo: { priceMicro: 9000, enrich: async () => { calls.dfs += 1; return { hit: true, costMicro: 9000, data: {} }; } },
    firecrawl: { priceMicro: 1000, enrich: async () => { calls.fc += 1; return { hit: true, costMicro: 1000, data: {} }; } },
  };
  const out = await waterfall.runWaterfall(S2, { contacts: [d], capCents: 0, adapters: pricey });
  assert.equal(calls.dfs + calls.fc, 0);
  assert.equal(out.claims[0].status, 'capped');
  assert.equal(out.costMicro, 0);
});

test('dry run: reports what would process, writes no claims, calls no adapter', async () => {
  const S3 = { workspaceId: 9904, projectId: 9902, userId: 7 };
  const f = await seedContact(S3, { name: 'Fresh', phone: '(859) 555-0177', company: 'Fresh Co' });
  const calls = { dfs: 0, fc: 0 };
  const dry = await waterfall.runWaterfall(S3, { contacts: [f], capCents: 25, dryRun: true, adapters: fixtureAdapters(calls) });
  assert.equal(dry.run.dryRun, true);
  assert.equal(dry.processed, 1);
  assert.equal(calls.dfs + calls.fc, 0);
  assert.equal(await runnerStore.countClaimed(S3, ['+18595550177']), 0, 'a dry run leaves the ledger untouched');
  const real = await waterfall.runWaterfall(S3, { contacts: [f], capCents: 25, adapters: fixtureAdapters(calls) });
  assert.equal(real.processed, 1);
  assert.equal(real.claims[0].status, 'done');
});

test('a failed claim is retryable: the next run reclaims the same row and finishes it', async () => {
  const S4 = { workspaceId: 9905, projectId: 9902, userId: 7 };
  const g = await seedContact(S4, { name: 'Flaky', phone: '(859) 555-0166', company: 'Flaky Co' });
  let down = true;
  const flaky = {
    dataforseo: { priceMicro: 3000, enrich: async () => { if (down) throw new Error('provider 503'); return { hit: true, costMicro: 3000, data: { website: 'https://flaky.example' } }; } },
    firecrawl: { priceMicro: 1000, enrich: async () => ({ hit: false, costMicro: 1000, data: {} }) },
  };
  const first = await waterfall.runWaterfall(S4, { contacts: [g], capCents: 25, adapters: flaky });
  assert.equal(first.claims[0].status, 'failed');
  const claimId = first.claims[0].id;
  down = false;
  const second = await waterfall.runWaterfall(S4, { contacts: [g], capCents: 25, adapters: flaky });
  assert.equal(second.processed, 1);
  assert.equal(second.claims[0].status, 'done');
  assert.equal(second.claims[0].id, claimId, 'same ledger row — exactly one claim per contact, ever');
});

test('a contact with no phone, email or id is counted, never claimed, never crashes the run', async () => {
  const calls = { dfs: 0, fc: 0 };
  const out = await waterfall.runWaterfall(S, { contacts: [{ name: 'Nobody' }], capCents: 25, adapters: fixtureAdapters(calls) });
  assert.equal(out.noKey, 1);
  assert.equal(out.processed, 0);
});
