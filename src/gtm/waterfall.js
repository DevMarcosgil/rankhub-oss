// GTM Executors Phase 1 — the enrichment waterfall runner (D8/D9).
// Cheapest source first (DataForSEO, then Firecrawl), a per-contact cost
// cap enforced BEFORE each tier call, and exactly-once processing via
// the claim ledger: a contact whose claim is already terminal
// (done / miss / capped) is skipped, and the skip is counted from the
// ledger, never from memory. Every contact's spend lands on its claim
// row with a per-tier trail — the run's costed log. Adapters are
// injected (production: src/gtm/waterfall-adapters.js; tests: fixtures),
// following the Lead Builder's injected-fetcher pattern.
//
// The EMAIL PHASE (the email-finding tier) runs after the enrichment
// tiers, in waterfall order, for a contact that still has no email:
// the optional `emailfind` adapter (production: MillionVerifier-backed,
// src/gtm/email-finder.js) verifies a scraped address or a name
// permutation, cap-checked against the remaining budget like every
// tier. Its outcome is written back — before this phase existed the
// waterfall never wrote anything to the contact, so crm_contacts.email
// stayed NULL and every send refused with "No valid email address":
// a found email lands on crm_contacts.email (never overwriting one
// already there) with its source in the claim result, and a VERIFIED
// email flips the outreach-ready stamp Lead Builder applied at push
// (the 'not-outreach-ready' tag comes off, lead_records.outreach_ready
// goes to 1). An unverified find is written but does NOT flip the
// stamp; a catchall is recorded as a candidate only.
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { claimKeyFor, costAllowed } from './runners.js';
import * as store from './runner-store.js';

const TIERS = ['dataforseo', 'firecrawl'];

// The runner's list: the project's CRM contacts carrying the runner's
// tag (default 'lead-builder' — the tag Lead Builder pushes carry),
// oldest first, capped per run so one tap can never fan out unbounded.
// The SELECT carries every field the production adapters dereference
// (waterfall-adapters.js): company/name for the search, city/state for
// the DataForSEO location, website for the Firecrawl scrape. city/state
// are crm_contacts columns (migration 105); a contact's website lives
// on its Lead Builder record (lead_records.website, migration 917,
// linked by crm_contact_id), so it is read from there.
export async function listContacts(s, tag = 'lead-builder', limit = 200) {
  const lim = Math.min(500, Math.max(1, limit | 0));
  return q(`SELECT c.id, c.name, c.email, c.phone, c.company, c.city, c.state,
      (SELECT lr.website FROM lead_records lr
        WHERE lr.crm_contact_id = c.id AND lr.workspace_id = c.workspace_id AND lr.project_id = c.project_id
        ORDER BY lr.id LIMIT 1) AS website FROM crm_contacts c
    JOIN crm_contact_tags t ON t.contact_id = c.id AND t.workspace_id = c.workspace_id
    WHERE c.workspace_id = ? AND c.project_id = ? AND t.tag = ? AND c.archived_at IS NULL
    ORDER BY c.id LIMIT ${lim}`, [s.workspaceId, s.projectId, String(tag || 'lead-builder').slice(0, 50)]);
}

export async function runWaterfall(s, {
  runnerId = null, itemId = null, campaignId = null, mode = 'auto',
  contacts = [], capCents = 25, dryRun = false, adapters = null,
} = {}) {
  if (!adapters || TIERS.some((t) => !adapters[t] || typeof adapters[t].enrich !== 'function')) {
    fail(400, 'The waterfall needs an adapter per tier (dataforseo, firecrawl).');
  }
  const run = await store.startRun(s, { runnerId, runnerKey: 'enrichment-waterfall', campaignId, itemId, mode, dryRun });
  let processed = 0;
  let skippedDone = 0;
  let skippedClaimed = 0;
  let noKey = 0;

  for (const contact of contacts) {
    const key = claimKeyFor(contact);
    if (!key) { noKey += 1; continue; }
    if (dryRun) {
      // A dry run writes no claims and calls no adapter: it reports what
      // a real run would do, from the ledger as it stands.
      if (await store.countClaimed(s, [key])) skippedDone += 1; else processed += 1;
      continue;
    }
    const claim = await store.claimContact(s, { runId: run.id, contactId: contact.id ?? null, claimKey: key });
    if (!claim.claimed) {
      if (claim.existing?.status === 'claimed') skippedClaimed += 1; else skippedDone += 1;
      continue;
    }
    let cost = 0;
    let hit = null;
    let failure = null;
    let capped = false;
    const trail = [];
    for (const tier of TIERS) {
      const adapter = adapters[tier];
      const price = typeof adapter.priceMicro === 'function' ? Number(adapter.priceMicro(contact)) || 0 : Number(adapter.priceMicro) || 0;
      if (!costAllowed(cost, price, capCents)) { capped = true; break; }
      try {
        const res = await adapter.enrich(contact);
        const charged = res && res.costMicro != null ? Number(res.costMicro) || 0 : price;
        cost += charged;
        trail.push({ tier, costMicro: charged, hit: !!(res && res.hit) });
        if (res && res.hit) { hit = { tier, data: res.data || {} }; break; }
      } catch (e) {
        failure = String(e?.message || e).slice(0, 200);
        trail.push({ tier, costMicro: 0, hit: false, error: failure });
        break;
      }
    }
    // --- Email phase + write-back (see header) ----------------------
    let emailOutcome = null;
    let writtenEmail = null;
    let writtenSource = null;
    if (!failure && adapters.emailfind && typeof adapters.emailfind.enrich === 'function'
        && !String(contact.email || '').trim()) {
      const ctx = { data: hit ? hit.data || {} : {} };
      const ea = adapters.emailfind;
      const reservation = typeof ea.priceMicro === 'function' ? Number(ea.priceMicro(contact, ctx)) || 0 : Number(ea.priceMicro) || 0;
      if (!costAllowed(cost, reservation, capCents)) {
        emailOutcome = { outcome: 'capped', invalidated: [] };
      } else {
        let res = null;
        try { res = await ea.enrich(contact, ctx); } catch (e) { emailOutcome = { outcome: 'error', error: String(e?.message || e).slice(0, 200), invalidated: [] }; }
        if (res) {
          const charged = res.costMicro != null ? Number(res.costMicro) || 0 : 0;
          cost += charged;
          const d = res.data || {};
          if (d.attempted) trail.push({ tier: 'emailfind', costMicro: charged, hit: !!res.hit });
          if (d.needsConfig) emailOutcome = { outcome: 'needs_config', invalidated: d.invalidated || [] };
          else if (res.hit && d.email) emailOutcome = { outcome: 'verified', email: d.email, invalidated: d.invalidated || [] };
          else if (d.emailCandidate) emailOutcome = { outcome: 'catchall_only', candidate: d.emailCandidate, invalidated: d.invalidated || [] };
          else if (d.skipped) emailOutcome = { outcome: 'no_candidates', invalidated: [] };
          else emailOutcome = { outcome: 'none_found', invalidated: d.invalidated || [] };
        }
      }
      const invalidated = new Set(emailOutcome?.invalidated || []);
      const scraped = (ctx.data.emails || []).map((e) => String(e || '').trim().toLowerCase()).find((e) => e && !invalidated.has(e)) || null;
      if (emailOutcome?.outcome === 'verified') { writtenEmail = emailOutcome.email; writtenSource = 'millionverifier'; }
      else if (scraped) { writtenEmail = scraped; writtenSource = 'firecrawl'; }
      if (writtenEmail && contact.id != null) {
        const upd = await q(`UPDATE crm_contacts SET email = ? WHERE id = ? AND workspace_id = ? AND project_id = ? AND (email IS NULL OR email = '')`,
          [writtenEmail, contact.id, s.workspaceId, s.projectId]);
        if (!upd?.affectedRows) { writtenEmail = null; writtenSource = null; }
        else if (writtenSource === 'millionverifier') {
          await q('DELETE FROM crm_contact_tags WHERE workspace_id = ? AND contact_id = ? AND tag = ?', [s.workspaceId, contact.id, 'not-outreach-ready']);
          await q('UPDATE lead_records SET outreach_ready = 1 WHERE crm_contact_id = ? AND workspace_id = ? AND project_id = ?', [contact.id, s.workspaceId, s.projectId]);
        }
      } else { writtenEmail = null; writtenSource = null; }
      if (!hit && writtenEmail && writtenSource === 'millionverifier') hit = { tier: 'emailfind', data: {} };
    }
    const emailFields = emailOutcome ? {
      emailOutcome: emailOutcome.outcome,
      ...(writtenEmail ? { email: writtenEmail, emailSource: writtenSource, emailVerified: writtenSource === 'millionverifier' } : {}),
      ...(emailOutcome.candidate ? { emailCandidate: emailOutcome.candidate } : {}),
    } : {};

    if (failure) {
      await store.recordClaimResult(s, claim.claimId, { tier: trail.at(-1)?.tier || null, source: null, status: 'failed', costMicro: cost, result: { trail, error: failure } });
    } else if (hit) {
      await store.recordClaimResult(s, claim.claimId, { tier: hit.tier, source: hit.tier, status: 'done', costMicro: cost, result: { ...hit.data, trail, ...emailFields } });
    } else if (capped && trail.length === 0) {
      await store.recordClaimResult(s, claim.claimId, { tier: null, source: null, status: 'capped', costMicro: cost, result: { trail, capCents, ...emailFields } });
    } else {
      const last = trail.at(-1);
      await store.recordClaimResult(s, claim.claimId, { tier: last?.tier || null, source: last?.tier || null, status: 'miss', costMicro: cost, result: { trail, capped, ...emailFields } });
    }
    processed += 1;
  }

  const totals = dryRun ? { rows: 0, costMicro: 0 } : await store.claimTotals(s, run.id);
  const finished = await store.finishRun(s, run.id, {
    status: 'done', processed, skippedDone, costMicro: totals.costMicro,
    detail: { noKey, skippedClaimed, capCents, dryRun },
  });
  return {
    run: finished, processed, skippedDone, skippedClaimed, noKey,
    costMicro: totals.costMicro,
    claims: dryRun ? [] : await store.claimsForRun(s, run.id),
  };
}
