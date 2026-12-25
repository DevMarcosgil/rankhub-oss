// GTM email layer — the enrichment waterfall's missing email-finding
// tier. Before this build the waterfall had two tiers (DataForSEO Maps,
// Firecrawl scrape) and NO write-back: results lived only in the claim
// ledger, crm_contacts.email stayed NULL, every send refused with "No
// valid email address", and lead_records.outreach_ready could never
// flip. This suite proves the tier: it fires after the enrichment tiers
// in waterfall order, the per-contact cap blocks its provider call,
// a found+verified email lands on the contact and flips the
// outreach-ready stamp (tag removed + lead_records.outreach_ready=1),
// a miss leaves the contact not-ready, a catchall is NOT a verification,
// an unconfigured verifier runs dark-honest (needs_config, nothing
// fabricated), and spend reconciles claim-by-claim with the run total.
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_gtmemail
//     node scripts/quiet.mjs -- node --test test/gtm-email-layer.db.test.js
process.env.DATAFORSEO_LOGIN = process.env.DATAFORSEO_LOGIN || 'test-login';
process.env.DATAFORSEO_PASSWORD = process.env.DATAFORSEO_PASSWORD || 'test-password';
process.env.FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY || 'test-firecrawl-key';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const waterfall = await import('../src/gtm/waterfall.js');
const { productionAdapters } = await import('../src/gtm/waterfall-adapters.js');
const { createEmailFinder, buildCandidates, VERIFY_MICRO, MAX_CHECKS } = await import('../src/gtm/email-finder.js');

const S = { workspaceId: 9911, projectId: 22, userId: 7 }; // Project 22 = the sandbox tenant

before(async () => { assert.ok(ok, 'test DB unavailable'); await resetTables(); });
after(async () => { await closePool(); });

// Seed in the exact shape Lead Builder's push leaves behind: contact
// row, 'lead-builder' + 'not-outreach-ready' tags, and the linked
// lead_records row born outreach_ready = 0.
async function seedPushedContact(scope, { name, phone = '', email = null, company = '', city = '', state = '', website = null }) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company, city, state) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, name, email, phone, company, city, state]);
  const id = Number(r.insertId);
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, id, 'lead-builder']);
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, id, 'not-outreach-ready']);
  if (website != null) {
    await q('INSERT INTO lead_records (run_id, campaign_id, workspace_id, project_id, name, phone, website, crm_contact_id, outreach_ready) VALUES (?,?,?,?,?,?,?,?,0)',
      [1, 1, scope.workspaceId, scope.projectId, name, phone, website, id]);
  }
  return id;
}

async function stampOf(scope, contactId) {
  const tag = await one('SELECT tag FROM crm_contact_tags WHERE workspace_id = ? AND contact_id = ? AND tag = ?', [scope.workspaceId, contactId, 'not-outreach-ready']);
  const lr = await one('SELECT outreach_ready FROM lead_records WHERE crm_contact_id = ? AND workspace_id = ? AND project_id = ?', [contactId, scope.workspaceId, scope.projectId]);
  const c = await one('SELECT email FROM crm_contacts WHERE id = ? AND workspace_id = ? AND project_id = ?', [contactId, scope.workspaceId, scope.projectId]);
  return { tagged: !!tag, outreachReady: lr ? Number(lr.outreach_ready) : null, email: c?.email ?? null };
}

// Fixture enrichment tiers (Phase 1 shapes/prices) + the REAL email
// finder driven by a stub verifier, so verdicts are exact.
function fixtureTiers({ dfsHit = true, fcEmails = null } = {}) {
  return {
    dataforseo: {
      priceMicro: 3000,
      enrich: async (c) => dfsHit
        ? { hit: true, costMicro: 3000, data: { website: 'https://alpha.example', rating: 4.8 } }
        : { hit: false, costMicro: 3000, data: {} },
    },
    firecrawl: {
      priceMicro: 1000,
      enrich: async () => fcEmails
        ? { hit: true, costMicro: 1000, data: { emails: fcEmails, finalUrl: 'https://alpha.example/' } }
        : { hit: false, costMicro: 1000, data: {} },
    },
  };
}

test('pure: candidates are scraped-first, then permutations in popularity order, on the website domain', () => {
  const cands = buildCandidates(
    { name: 'Alpha Owner', email: null, website: 'https://www.alpha.example/contact' },
    { emails: ['Owner@Alpha.example'] },
  );
  assert.equal(cands[0], 'owner@alpha.example', 'the scraped address is candidate #1');
  assert.deepEqual(cands.slice(1), [
    'alpha.owner@alpha.example', 'alphaowner@alpha.example', 'alpha@alpha.example',
    'aowner@alpha.example', 'alpha_owner@alpha.example', 'owner.alpha@alpha.example',
  ]);
  assert.deepEqual(buildCandidates({ name: 'Alpha Owner', email: null, website: '' }, {}), [], 'no domain, no scraped address -> no candidates');
});

test('tier fires in waterfall order after a DataForSEO hit with no email; the verified email lands and flips the stamp', async () => {
  const id = await seedPushedContact(S, { name: 'Alpha Owner', phone: '(859) 555-0201', company: 'Alpha Roofing', city: 'Lexington', state: 'KY', website: 'https://alpha.example' });
  const rows = await waterfall.listContacts(S);
  const contact = rows.find((r) => r.id === id);
  const checked = [];
  const adapters = {
    ...fixtureTiers({ dfsHit: true }),
    emailfind: createEmailFinder({ verify: async (email) => { checked.push(email); return { result: email === 'alpha.owner@alpha.example' ? 'ok' : 'invalid' }; } }),
  };
  const out = await waterfall.runWaterfall(S, { contacts: [contact], capCents: 25, adapters });
  assert.equal(out.processed, 1);
  const claim = out.claims[0];
  assert.equal(claim.status, 'done');
  assert.deepEqual(claim.result.trail.map((t) => t.tier), ['dataforseo', 'emailfind'], 'email tier fires after the enrichment tiers, in order');
  assert.deepEqual(checked, ['alpha.owner@alpha.example'], 'permutations are validated in popularity order, stopping at the first valid');
  assert.equal(claim.result.email, 'alpha.owner@alpha.example');
  assert.equal(claim.result.emailSource, 'millionverifier');
  assert.equal(claim.result.emailVerified, true);
  assert.equal(claim.result.emailOutcome, 'verified');
  assert.equal(claim.costMicro, 3000 + VERIFY_MICRO, 'claim spend = DataForSEO + exactly one verification');
  const stamp = await stampOf(S, id);
  assert.equal(stamp.email, 'alpha.owner@alpha.example', 'the email landed on crm_contacts');
  assert.equal(stamp.tagged, false, 'the not-outreach-ready tag is removed');
  assert.equal(stamp.outreachReady, 1, 'lead_records.outreach_ready flipped to 1');
});

test('a scraped email is verified first: one check, verified source, stamp flips', async () => {
  const S2 = { workspaceId: 9912, projectId: 22, userId: 7 };
  const id = await seedPushedContact(S2, { name: 'Beta Owner', phone: '(859) 555-0202', company: 'Beta Gutters', website: 'https://beta.example' });
  const rows = await waterfall.listContacts(S2);
  const checked = [];
  const adapters = {
    ...fixtureTiers({ dfsHit: false, fcEmails: ['owner@beta.example'] }),
    emailfind: createEmailFinder({ verify: async (email) => { checked.push(email); return { result: 'ok' }; } }),
  };
  const out = await waterfall.runWaterfall(S2, { contacts: [rows.find((r) => r.id === id)], capCents: 25, adapters });
  const claim = out.claims[0];
  assert.deepEqual(checked, ['owner@beta.example'], 'the scraped address is the first (and only) verification');
  assert.equal(claim.result.email, 'owner@beta.example');
  assert.equal(claim.result.emailVerified, true);
  assert.equal(claim.costMicro, 3000 + 1000 + VERIFY_MICRO);
  const stamp = await stampOf(S2, id);
  assert.equal(stamp.email, 'owner@beta.example');
  assert.equal(stamp.outreachReady, 1);
  assert.equal(stamp.tagged, false);
});

test('cap: when the remaining budget cannot cover the email tier, the verifier is never called', async () => {
  const S3 = { workspaceId: 9913, projectId: 22, userId: 7 };
  const id = await seedPushedContact(S3, { name: 'Cap Owner', phone: '(859) 555-0203', company: 'Cap Co', website: 'https://cap.example' });
  const rows = await waterfall.listContacts(S3);
  let verifyCalls = 0;
  const adapters = {
    ...fixtureTiers({ dfsHit: true }),
    emailfind: createEmailFinder({ verify: async () => { verifyCalls += 1; return { result: 'ok' }; } }),
  };
  // Cap of 1 cent = 10,000 micro: DataForSEO (3,000) fits, the email
  // tier's worst-case reservation (6 checks x VERIFY_MICRO) does not.
  const out = await waterfall.runWaterfall(S3, { contacts: [rows.find((r) => r.id === id)], capCents: 1, adapters });
  assert.equal(verifyCalls, 0, 'the cap blocked the provider call before it was made');
  const claim = out.claims[0];
  assert.equal(claim.result.emailOutcome, 'capped');
  assert.equal(claim.costMicro, 3000, 'only the enrichment tier was charged');
  const stamp = await stampOf(S3, id);
  assert.equal(stamp.email, null);
  assert.equal(stamp.outreachReady, 0);
  assert.equal(stamp.tagged, true);
});

test('no email found: every candidate invalid -> nothing written, contact stays not-ready, spend is exactly the checks made', async () => {
  const S4 = { workspaceId: 9914, projectId: 22, userId: 7 };
  const id = await seedPushedContact(S4, { name: 'Miss Owner', phone: '(859) 555-0204', company: 'Miss Co', website: 'https://miss.example' });
  const rows = await waterfall.listContacts(S4);
  let checks = 0;
  const adapters = {
    ...fixtureTiers({ dfsHit: true }),
    emailfind: createEmailFinder({ verify: async () => { checks += 1; return { result: 'invalid' }; } }),
  };
  const out = await waterfall.runWaterfall(S4, { contacts: [rows.find((r) => r.id === id)], capCents: 25, adapters });
  const claim = out.claims[0];
  assert.equal(checks, MAX_CHECKS, 'validation stops at the per-contact check ceiling');
  assert.equal(claim.result.emailOutcome, 'none_found');
  assert.equal(claim.result.email, undefined);
  assert.equal(claim.costMicro, 3000 + MAX_CHECKS * VERIFY_MICRO, 'spend = enrichment + the checks actually made');
  assert.equal(out.costMicro, claim.costMicro, 'run total reconciles with the claim ledger');
  const stamp = await stampOf(S4, id);
  assert.equal(stamp.email, null);
  assert.equal(stamp.outreachReady, 0);
  assert.equal(stamp.tagged, true);
});

test('a catchall verdict is NOT a verification: candidate recorded, nothing written, stamp intact', async () => {
  const S5 = { workspaceId: 9915, projectId: 22, userId: 7 };
  const id = await seedPushedContact(S5, { name: 'Catch Owner', phone: '(859) 555-0205', company: 'Catch Co', website: 'https://catch.example' });
  const rows = await waterfall.listContacts(S5);
  const adapters = {
    ...fixtureTiers({ dfsHit: true }),
    emailfind: createEmailFinder({ verify: async () => ({ result: 'catchall' }) }),
  };
  const out = await waterfall.runWaterfall(S5, { contacts: [rows.find((r) => r.id === id)], capCents: 25, adapters });
  const claim = out.claims[0];
  assert.equal(claim.result.emailOutcome, 'catchall_only');
  assert.equal(claim.result.emailCandidate, 'catch.owner@catch.example');
  assert.equal(claim.result.email, undefined);
  const stamp = await stampOf(S5, id);
  assert.equal(stamp.email, null);
  assert.equal(stamp.outreachReady, 0);
  assert.equal(stamp.tagged, true);
});

test('dark-honest: the production adapter with no verifier key reports needs_config and fabricates nothing', async () => {
  const S6 = { workspaceId: 9916, projectId: 22, userId: 7 };
  const id = await seedPushedContact(S6, { name: 'Dark Owner', phone: '(859) 555-0206', company: 'Dark Co', website: 'https://dark.example' });
  const rows = await waterfall.listContacts(S6);
  const saved = process.env.MILLIONVERIFIER_API_KEY;
  delete process.env.MILLIONVERIFIER_API_KEY;
  try {
    const adapters = productionAdapters({ workspaceId: S6.workspaceId });
    assert.ok(adapters.emailfind, 'production wiring carries the email tier');
    // Fixture enrichment tiers stand in for DataForSEO/Firecrawl so the
    // only production surface under test is the email adapter itself.
    adapters.dataforseo = fixtureTiers({ dfsHit: true }).dataforseo;
    adapters.firecrawl = fixtureTiers({}).firecrawl;
    const out = await waterfall.runWaterfall(S6, { contacts: [rows.find((r) => r.id === id)], capCents: 25, adapters });
    const claim = out.claims[0];
    assert.equal(claim.result.emailOutcome, 'needs_config');
    assert.equal(claim.result.email, undefined, 'no email was fabricated');
    assert.equal(claim.costMicro, 3000, 'the dark tier charges nothing');
    const stamp = await stampOf(S6, id);
    assert.equal(stamp.email, null);
    assert.equal(stamp.outreachReady, 0);
    assert.equal(stamp.tagged, true);
  } finally {
    if (saved != null) process.env.MILLIONVERIFIER_API_KEY = saved;
  }
});

test('production seam: stubbed transport — DataForSEO hit, MillionVerifier verifies the first permutation, ledger reconciles', async () => {
  const S7 = { workspaceId: 9917, projectId: 22, userId: 7 };
  const id = await seedPushedContact(S7, { name: 'Seam Owner', phone: '(859) 555-0207', company: 'Seam Roofing', city: 'Lexington', state: 'KY', website: 'https://seam.example' });
  const rows = await waterfall.listContacts(S7);
  const mvCalls = [];
  const realFetch = globalThis.fetch;
  const saved = process.env.MILLIONVERIFIER_API_KEY;
  process.env.MILLIONVERIFIER_API_KEY = 'test-mv-key';
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.dataforseo.com/')) {
      const payload = { status_code: 20000, status_message: 'Ok.', cost: 0.003, tasks: [{ status_code: 20000, status_message: 'Ok.', cost: 0.003, result: [{ items: [{ title: 'Seam Roofing', url: 'https://seam.example', domain: 'seam.example', rating: { value: 4.9, votes_count: 12 }, address: '1 Seam St', phone: '(859) 555-0207' }] }] }] };
      return { ok: true, status: 200, json: async () => payload };
    }
    if (u.startsWith('https://api.millionverifier.com/')) {
      const email = new URL(u).searchParams.get('email');
      mvCalls.push(email);
      return { ok: true, status: 200, json: async () => ({ email, result: email === 'seam.owner@seam.example' ? 'ok' : 'invalid', resultcode: email === 'seam.owner@seam.example' ? 1 : 3 }) };
    }
    throw new Error(`unstubbed fetch in email-layer seam test: ${u}`);
  };
  try {
    const out = await waterfall.runWaterfall(S7, {
      contacts: [rows.find((r) => r.id === id)], capCents: 25, adapters: productionAdapters({ workspaceId: S7.workspaceId }),
    });
    const claim = out.claims[0];
    assert.deepEqual(mvCalls, ['seam.owner@seam.example']);
    assert.equal(claim.result.email, 'seam.owner@seam.example');
    assert.equal(claim.result.emailVerified, true);
    assert.equal(claim.costMicro, 3000 + VERIFY_MICRO);
    assert.equal(out.costMicro, claim.costMicro);
    const stamp = await stampOf(S7, id);
    assert.equal(stamp.email, 'seam.owner@seam.example');
    assert.equal(stamp.outreachReady, 1);
    assert.equal(stamp.tagged, false);
  } finally {
    globalThis.fetch = realFetch;
    if (saved == null) delete process.env.MILLIONVERIFIER_API_KEY; else process.env.MILLIONVERIFIER_API_KEY = saved;
  }
});

test('a contact that already has an email is never re-verified and never re-charged for the tier', async () => {
  const S8 = { workspaceId: 9918, projectId: 22, userId: 7 };
  const id = await seedPushedContact(S8, { name: 'Known Owner', phone: '(859) 555-0208', email: 'known@known.example', company: 'Known Co', website: 'https://known.example' });
  const rows = await waterfall.listContacts(S8);
  let verifyCalls = 0;
  const adapters = {
    ...fixtureTiers({ dfsHit: true }),
    emailfind: createEmailFinder({ verify: async () => { verifyCalls += 1; return { result: 'ok' }; } }),
  };
  const out = await waterfall.runWaterfall(S8, { contacts: [rows.find((r) => r.id === id)], capCents: 25, adapters });
  assert.equal(verifyCalls, 0);
  assert.equal(out.claims[0].costMicro, 3000);
  const stamp = await stampOf(S8, id);
  assert.equal(stamp.email, 'known@known.example', 'the existing email is never overwritten');
});
