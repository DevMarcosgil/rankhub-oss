// Backlink engine orchestration: discover -> store candidates -> verify -> classify. Used by the queue jobs
// (src/jobs/backlink_engine.js), the tool pages (Run) and the CLI (scripts/backlink-engine-run.mjs).
import fs from 'node:fs';
import * as store from './store.js';
import { queryVariants, runSearch, dfsSeed, profileFromHomepage, estimate } from './discover.js';
import { ensureCategories } from './categories.js';
import { verifyCandidates } from './verify.js';
import { intersect, competitorMap, verticalsFor } from './intersect.js';
import { normHost } from './extract.js';
import { rootDomain } from '../data/bridge.js';

// Known brand facts for our own sites (homepage JSON-LD says "Acme Property Services" on both CPR and CPS).
export const OWN = {
  'acmeroofing.example': { brands: ['Acme Roofing'], trade: 'roofing', owner: 'Workspace Owner', ownerWords: ['roofing', 'roofer'] },
  'acmeproperty.example': { brands: ['Acme Property Group'], trade: 'realty', owner: 'Workspace Owner', ownerWords: ['realtor', 'real estate'] },
  'acmerepair.example': { brands: ['Acme Property Repair'], trade: 'remodel', owner: 'Workspace Owner', ownerWords: ['remodel'] },
  'acmefacilities.example': { brands: ['Acme Property Services'], trade: 'b2b', owner: null, ownerWords: [] },
};

// profile = homepage facts + known facts + the target row (label/brands/phones the user typed).
export async function buildProfile(domain, { row = null, fetchImpl = fetch, cities = ['Richmond KY', 'Lexington KY'] } = {}) {
  const d = normHost(domain);
  const home = await profileFromHomepage(d, { fetchImpl }).catch(() => ({ brands: [], phones: [] }));
  const own = OWN[d] || {};
  // Typed names (row label/brands, known own brands) win; homepage names are a fallback only, because a
  // homepage <title> like "Roofing" would turn every roofing page into a false mention.
  const typed = [...(row?.brands || []), ...(row?.label ? [row.label] : []), ...(own.brands || [])];
  const brands = [...new Set(typed.length ? typed : home.brands)].filter(Boolean);
  const phones = [...new Set([...(row?.phones || []), ...home.phones])];
  return { domain: d, brands, phones, cities, localWords: ['kentucky', 'ky', 'richmond', 'lexington', 'berea', 'winchester', 'nicholasville', 'georgetown', 'louisville'], trade: own.trade || row?.vertical || null, owner: own.owner || null, ownerWords: own.ownerWords || [] };
}

// Competitors used for the "competitor + city" intersect queries for one of our sites.
export function intersectCompetitors(ourDomain, n = 3) {
  const map = competitorMap(ourDomain);
  return Object.entries(map).sort((a, b) => b[1].length - a[1].length).slice(0, n).map(([c]) => c);
}

// Imports a Common Crawl inbound file (scripts/backlink-commoncrawl.mjs output) as domain-level seeds.
export async function importCommonCrawl(workspaceId, target, file) {
  if (!file || !fs.existsSync(file)) return { seeds: 0, inGraph: null };
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const h = j.hosts?.[normHost(target)];
  if (!h) return { seeds: 0, inGraph: null };
  const hosts = [...new Set((h.inbound || []).filter((x) => !x.startsWith('id:')).map((x) => normHost(x)))];
  const created = await store.addCandidates(workspaceId, target, hosts.map((x) => ({ sourceUrl: store.domainSeedUrl(x), origin: 'commoncrawl' })));
  return { seeds: created, inGraph: h.vertices?.length > 0, scanned: !!j.scanned, release: j.release, hosts: hosts.length };
}

// discoverTarget: the paid step. Never called on a page load; only by an explicit Run (job) or the CLI.
export async function discoverTarget({ workspaceId, target, kind = 'own', profile, dfs, budgetUsd = Infinity, spent = 0, engines = ['google', 'bing'], depth = 100, seed = kind === 'competitor', seedLimit = 500, competitors = [], log = () => {} }) {
  const runId = await store.startRun(workspaceId, target, 'discover');
  const variants = queryVariants({ ...profile, competitors: kind === 'own' ? competitors : [] });
  const summary = { variants: variants.length, byOrigin: {}, errors: [] };
  let cost = 0; let calls = 0; let created = 0;
  try {
    if (seed) {
      const est = estimate({ backlinksRows: seedLimit });
      if (spent + est <= budgetUsd) {
        try {
          const s = await dfsSeed(dfs, target, { limit: seedLimit });
          cost += s.cost; calls++;
          created += await store.addCandidates(workspaceId, target, s.rows);
          summary.byOrigin.dfs_backlinks = s.rows.length; summary.dfsTotal = s.total;
          log(`[${target}] DataForSEO seed: ${s.rows.length} rows ($${s.cost})`);
        } catch (e) { summary.errors.push({ step: 'dfs_backlinks', error: e.message }); }
      } else summary.errors.push({ step: 'dfs_backlinks', error: 'skipped: budget' });
    }
    const s = await runSearch(dfs, variants, { target, engines, depth, budgetUsd, spent: spent + cost });
    cost += s.cost; calls += s.calls;
    summary.errors.push(...s.errors.map((e) => ({ step: `search_${e.engine}`, q: e.q, error: e.error })));
    summary.stoppedAtBudget = s.stoppedAtBudget;
    summary.goto = s.goto; // D-473: Google goto links resolved to pages, failed, kept as domain seeds, dropped
    for (const c of s.candidates) summary.byOrigin[c.origin] = (summary.byOrigin[c.origin] || 0) + 1;
    created += await store.addCandidates(workspaceId, target, s.candidates);
    // Repository enrichment (2026-11-29): cache a Labs category per referring domain while the run still
    // has budget, so the Categories profile reads free forever after. Best effort; failures stay unclassified.
    try {
      const domains = await store.linkingDomains(workspaceId, target);
      const ec = await ensureCategories(workspaceId, [...domains], dfs, { budgetUsd, spent: spent + cost });
      cost += ec.cost; calls += ec.calls;
      if (ec.filled) { summary.categoriesFilled = ec.filled; log(`[${target}] categories: ${ec.filled} referring domains classified ($${ec.cost})`); }
    } catch (e) { summary.errors.push({ step: 'categories', error: e.message }); }
    const gotoNote = s.goto && (s.goto.resolved || s.goto.failed) ? `; goto links ${s.goto.resolved} resolved, ${s.goto.failed} not` : '';
    log(`[${target}] search: ${s.calls} calls, ${s.candidates.length} URLs, $${s.cost}${gotoNote}`);
    summary.cost = Math.round(cost * 10000) / 10000;
    await store.finishRun(runId, { queries: calls, candidates: created, cost: summary.cost, summary });
    return { runId, calls, cost: summary.cost, created, summary };
  } catch (e) {
    await store.finishRun(runId, { state: 'failed', queries: calls, candidates: created, cost, summary: { ...summary, error: e.message } });
    throw e;
  }
}

// verifyTarget: the free step. Visits pending candidates (never checked or older than staleDays).
export async function verifyTarget({ workspaceId, target, profile, limit = 400, staleDays = 6, deadline = Infinity, fetchImpl = fetch, wait, log = () => {} }) {
  const pending = await store.pendingForVerify(workspaceId, target, { limit, staleDays });
  if (!pending.length) return { checked: 0, remaining: 0, byStatus: {} };
  const runId = await store.startRun(workspaceId, target, 'verify');
  const byStatus = {};
  let checked = 0;
  await verifyCandidates(pending.map((p) => ({ sourceUrl: p.source_url, prevStatus: p.status })), {
    target, profile, fetchImpl, deadline, ...(wait ? { wait } : {}),
    onResult: async (r) => { await store.saveResult(workspaceId, target, r); byStatus[r.status] = (byStatus[r.status] || 0) + 1; checked++; },
  });
  const remaining = (await store.pendingForVerify(workspaceId, target, { limit: 1, staleDays })).length;
  await store.finishRun(runId, { verified: checked, summary: { byStatus, remaining } });
  log(`[${target}] verified ${checked}: ${JSON.stringify(byStatus)}`);
  return { checked, remaining, byStatus };
}

// Opportunities for one of our sites: domains linking to 2+ competitors (branch data + added competitors' live
// links) and not to us (our live links + seeds).
export async function intersectFor(workspaceId, ourDomain, { min = 2 } = {}) {
  const ours = await store.linkingDomains(workspaceId, ourDomain);
  const verts = verticalsFor(ourDomain);
  const added = (await store.listTargets(workspaceId, { kind: 'competitor' })).filter((t) => !t.vertical || verts.includes(t.vertical));
  const extra = {};
  for (const t of added) {
    const live = await store.listBacklinks(workspaceId, t.domain, { status: ['live', 'unverified'] });
    const refs = [...new Set(live.filter((r) => r.class !== 'spam').map((r) => rootDomain(r.source_domain)))];
    if (refs.length) extra[t.domain] = refs;
  }
  const map = competitorMap(ourDomain, { extra });
  return { rows: intersect({ competitors: map, ours, min, exclude: [ourDomain, ...Object.keys(OWN)] }), competitors: Object.keys(map).length };
}
