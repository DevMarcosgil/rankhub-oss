// Link repository (Marcos, 2026-11-29): RankHub's own accumulating backlink index.
//
// The store (migration 050: backlink_targets / backlink_sources / backlinks / backlink_runs) IS the
// repository: discovery appends candidates, the verifier confirms live links with anchors, and rows are
// never wiped — first_seen is set once, last_seen advances while a link lives, and a vanished link flips
// to `lost` instead of being deleted. This module is the repository's front door:
//   seedRepository()  registers the seed set (our companies + the tracked competitors) as targets, with
//                     the 2026-10-02 competitor research as domain-level referring seeds.
//   repoOverview / repoRefdomains / repoAnchors / repoHistory
//                     read models over the accumulated rows — the source the Semrush/Ahrefs backlink
//                     pages can stand on for any domain we have actually scanned.
// Coverage honesty: the repository knows only the seeds it has scanned (plus what imports added). It is
// deep and exact for those domains and empty for the rest of the web — the opposite trade from Ahrefs'
// index, and the pages must say so (see the tabs' computed notes).
import { q } from '../db.js';
import * as store from './store.js';
import { normHost } from './extract.js';
import { loadCompetitorData } from './intersect.js';

// Our companies' domains (the sweep's OWN profiles live in engine.js; acmelistings.example and
// acmelistings.example are seeded here per Marcos's 2026-11-29 seed list).
export const OWN_SEED_DOMAINS = [
  'acmeroofing.example',
  'acmerepair.example',
  'acmefacilities.example',
  'acmelistings.example',
  'acmelistings.example',
  'acmeproperty.example',
];

// Competitor domains from the tracked research file (data/backlinks/competitor-refdomains.json):
// [{ domain, label, vertical, refdomains: [referring domain, ...] }]. Guarded: a missing file seeds none.
export function competitorSeeds(data = loadCompetitorData()) {
  const out = [];
  for (const [vertical, v] of Object.entries(data?.verticals || {})) {
    for (const [domain, info] of Object.entries(v.competitors || {})) {
      out.push({ domain: normHost(domain), label: info?.name || null, vertical, refdomains: info?.refdomains || [] });
    }
  }
  return out;
}

// Idempotent: registers every seed target and the competitors' known referring domains as candidates.
// Returns counts so a run can report exactly what it added. Never deletes anything.
export async function seedRepository(workspaceId, { projectId = 0, data = loadCompetitorData() } = {}) {
  let own = 0; let competitors = 0; let refdomainSeeds = 0;
  for (const domain of OWN_SEED_DOMAINS) {
    await store.addTarget({ workspaceId, projectId, domain, kind: 'own', seededFrom: 'link repository seed 2026-11-29' });
    own++;
  }
  for (const c of competitorSeeds(data)) {
    if (!c.domain || OWN_SEED_DOMAINS.includes(c.domain)) continue;
    await store.addTarget({ workspaceId, projectId, domain: c.domain, kind: 'competitor', label: c.label, vertical: c.vertical, seededFrom: 'competitor research 2026-10-02' });
    competitors++;
    if (c.refdomains.length) {
      refdomainSeeds += await store.addCandidates(workspaceId, c.domain, c.refdomains.map((d) => ({ sourceUrl: store.domainSeedUrl(d), origin: 'semrush_top10' })));
    }
  }
  return { own, competitors, refdomainSeeds };
}

// ---------- read model (page loads: MySQL only, $0) ----------

export async function repoOverview(workspaceId, target) {
  const t = normHost(target);
  const c = await store.counts(workspaceId, t);
  const [agg] = await q(`SELECT COUNT(DISTINCT source_domain) AS refdomains,
      COUNT(DISTINCT CASE WHEN status = 'live' THEN source_domain END) AS live_refdomains,
      MIN(first_seen) AS first_scan, MAX(last_checked) AS last_scan
    FROM backlinks WHERE workspace_id = ? AND target = ? AND source_url NOT LIKE 'domain:%'`, [workspaceId, t]);
  const runs = await store.recentRuns(workspaceId, t, 1);
  return {
    target: t,
    counts: c,
    referringDomains: Number(agg?.refdomains || 0),
    liveReferringDomains: Number(agg?.live_refdomains || 0),
    firstScan: agg?.first_scan || null,
    lastScan: agg?.last_scan || null,
    lastRun: runs[0] || null,
  };
}

// One row per referring domain: live/total page links, first/last seen, a sample live anchor.
// The sample anchor is the most recently seen live one; last_seen is second-precision, so rows seen
// in the same second tie-break by id (later-inserted = later seen in the scan batch).
export async function repoRefdomains(workspaceId, target, { limit = 500 } = {}) {
  const t = normHost(target);
  const rows = await q(`SELECT source_domain,
      COUNT(*) AS pages,
      SUM(status = 'live') AS live_pages,
      SUM(status = 'lost') AS lost_pages,
      MIN(first_seen) AS first_seen, MAX(last_seen) AS last_seen,
      (SELECT anchor FROM backlinks b2 WHERE b2.workspace_id = b.workspace_id AND b2.target = b.target
         AND b2.source_domain = b.source_domain AND b2.status = 'live' AND b2.anchor IS NOT NULL
         ORDER BY b2.last_seen DESC, b2.id DESC LIMIT 1) AS sample_anchor,
      MAX(class) AS class
    FROM backlinks b WHERE workspace_id = ? AND target = ? AND source_url NOT LIKE 'domain:%'
    GROUP BY source_domain ORDER BY live_pages DESC, pages DESC LIMIT ?`, [workspaceId, t, limit]);
  return rows.map((r) => ({ ...r, pages: Number(r.pages), live_pages: Number(r.live_pages), lost_pages: Number(r.lost_pages) }));
}

// Anchor distribution over live links (what the Anchors tab shows from an index; here from our scans).
export async function repoAnchors(workspaceId, target, { limit = 200 } = {}) {
  const t = normHost(target);
  const rows = await q(`SELECT COALESCE(NULLIF(anchor, ''), '(no text)') AS anchor, COUNT(*) AS n
    FROM backlinks WHERE workspace_id = ? AND target = ? AND status = 'live'
    GROUP BY anchor ORDER BY n DESC LIMIT ?`, [workspaceId, t, limit]);
  return rows.map((r) => ({ anchor: r.anchor, n: Number(r.n) }));
}

// Pure: monthly new/lost series from stored rows. New = first_seen month. Lost is approximate by design:
// a lost row's transition is not timestamped, so lost links are counted in the month they were last
// checked (last_checked) — the month we confirmed the loss, never a backdated guess.
export function historyFromRows(rows) {
  const byMonth = new Map();
  const bump = (month, key) => {
    if (!month) return;
    if (!byMonth.has(month)) byMonth.set(month, { month, newLinks: 0, lostLinks: 0, newRefdomains: 0 });
    byMonth.get(month)[key]++;
  };
  const seenDomains = new Set();
  for (const r of rows || []) {
    const fm = r.first_seen ? new Date(r.first_seen).toISOString().slice(0, 7) : null;
    bump(fm, 'newLinks');
    if (fm && r.source_domain && !seenDomains.has(`${fm}|${r.source_domain}`)) { seenDomains.add(`${fm}|${r.source_domain}`); bump(fm, 'newRefdomains'); }
    if (r.status === 'lost') bump(r.last_checked ? new Date(r.last_checked).toISOString().slice(0, 7) : null, 'lostLinks');
  }
  return [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
}

export async function repoHistory(workspaceId, target) {
  const t = normHost(target);
  const rows = await q(`SELECT source_domain, status, first_seen, last_checked FROM backlinks
    WHERE workspace_id = ? AND target = ? AND source_url NOT LIKE 'domain:%'`, [workspaceId, t]);
  return historyFromRows(rows);
}
