// The waterfall's email-finding tier (playbook §5, the DIY finder):
// candidates first — an address the business itself published (the
// Firecrawl tier's scrape) is checked before any guess — then format
// permutations of the contact's name on the business domain, validated
// in popularity order, stopping at the first 'ok'. A catchall verdict
// is recorded as an unverified candidate, never as a find: only a
// verifier 'ok' makes a contact outreach-ready.
//
// Price is an ESTIMATE like the other tiers' (provider invoices remain
// authoritative): VERIFY_MICRO per verification, and a contact never
// burns more than MAX_CHECKS verifications in one run. priceMicro
// reserves the worst case for the candidates actually on hand, so the
// waterfall's pre-call cap check sees the full exposure before any
// provider call is made.
import { millionverifierConfigured, verifyEmail } from './email-verifier.js';

export const VERIFY_MICRO = 3000; // $0.003/verification — estimate, see header
export const MAX_CHECKS = 6;

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

export function domainOf(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return null;
  const host = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split('/')[0].split(':')[0].replace(/^www\./, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

function nameParts(name) {
  const tokens = String(name || '').toLowerCase().replace(/[^a-z\s'-]/g, ' ').split(/\s+/).map((t) => t.replace(/[^a-z]/g, '')).filter((t) => t.length >= 2);
  if (!tokens.length) return null;
  return { first: tokens[0], last: tokens.length > 1 ? tokens[tokens.length - 1] : null };
}

// Ordered candidates: scraped addresses (already in hand, cheapest to
// confirm) first, then name permutations in popularity order —
// first.last, firstlast, first, flast, first_last, last.first — on the
// business domain (contact website, else the enrichment hit's website).
export function buildCandidates(contact = {}, data = {}) {
  const out = [];
  const seen = new Set();
  const push = (email) => {
    const e = String(email || '').trim().toLowerCase();
    if (EMAIL_RE.test(e) && !seen.has(e)) { seen.add(e); out.push(e); }
  };
  for (const e of data.emails || []) push(e);
  const domain = domainOf(contact.website) || domainOf(data.website) || domainOf(data.finalUrl);
  const parts = nameParts(contact.name);
  if (domain && parts) {
    const { first, last } = parts;
    if (last) {
      push(`${first}.${last}@${domain}`);
      push(`${first}${last}@${domain}`);
    }
    push(`${first}@${domain}`);
    if (last) {
      push(`${first[0]}${last}@${domain}`);
      push(`${first}_${last}@${domain}`);
      push(`${last}.${first}@${domain}`);
    }
  }
  const own = String(contact.email || '').trim().toLowerCase();
  return out.filter((e) => e !== own);
}

const defaultVerify = async (email) => {
  const r = await verifyEmail(email);
  return r.ok ? { result: r.result } : { result: 'error', error: r.error };
};

// The adapter factory, in the waterfall's adapter shape. `verify` is
// injectable for tests (an injected verifier is its own configuration);
// production uses the MillionVerifier client, configured by env key.
// enrich(contact, ctx) — ctx.data is the enrichment accumulated by the
// earlier tiers (website, scraped emails). Returns the standard
// { hit, costMicro, data } shape; hit means a VERIFIED email.
export function createEmailFinder({ verify, env = process.env } = {}) {
  const verifyFn = verify || defaultVerify;
  const configured = () => !!verify || millionverifierConfigured(env);
  return {
    priceMicro: (contact, ctx = {}) => {
      if (!configured()) return 0;
      return Math.min(buildCandidates(contact, ctx.data || {}).length, MAX_CHECKS) * VERIFY_MICRO;
    },
    enrich: async (contact, ctx = {}) => {
      if (!configured()) {
        return { hit: false, costMicro: 0, data: { attempted: false, needsConfig: true, error: 'MillionVerifier is not configured (MILLIONVERIFIER_API_KEY)' } };
      }
      const candidates = buildCandidates(contact, ctx.data || {});
      if (!candidates.length) {
        return { hit: false, costMicro: 0, data: { attempted: false, skipped: 'no email candidates (no scraped address, no name + domain to permute)' } };
      }
      let checked = 0;
      const invalidated = [];
      let catchallCandidate = null;
      for (const candidate of candidates) {
        if (checked >= MAX_CHECKS) break;
        checked += 1;
        let verdict;
        try { verdict = await verifyFn(candidate); } catch (e) { verdict = { result: 'error', error: String(e?.message || e).slice(0, 160) }; }
        if (verdict.result === 'ok') {
          return { hit: true, costMicro: checked * VERIFY_MICRO, data: { attempted: true, checked, email: candidate, verified: true, invalidated } };
        }
        if (verdict.result === 'invalid') { invalidated.push(candidate); continue; }
        if (verdict.result === 'catchall') { catchallCandidate = catchallCandidate || candidate; continue; }
        // unknown / error: stop rather than burn the contact's budget
        // on a verifier that cannot give a verdict right now.
        return { hit: false, costMicro: checked * VERIFY_MICRO, data: { attempted: true, checked, invalidated, emailCandidate: catchallCandidate, verification: 'unknown', error: verdict.error || 'verifier returned no verdict' } };
      }
      return {
        hit: false, costMicro: checked * VERIFY_MICRO,
        data: { attempted: true, checked, invalidated, emailCandidate: catchallCandidate, verification: catchallCandidate ? 'catchall' : 'invalid' },
      };
    },
  };
}
