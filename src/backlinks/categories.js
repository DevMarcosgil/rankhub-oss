// Referring-domain categories for the link repository (Semrush backlinks_categories_profile).
//
// DataForSEO Labs categories_for_domain gives one domain's Google category path per paid call ($0.02).
// Calling it per referring domain per page view would burn money on every load, so answers are cached
// in backlink_refdomain_categories (migration 524): filled during paid discovery runs (engine.js) for
// domains the repository actually holds, then read for free by the Categories tab. A domain with no
// cached row is reported as unclassified — never guessed.
import { q } from '../db.js';
import { normHost } from './extract.js';

export const CATEGORIES_ENDPOINT = 'dataforseo_labs/google/categories_for_domain/live';
export const CATEGORY_COST = 0.02; // src/data/dataforseo.js price table

const parse = (v) => { if (v == null) return null; if (Array.isArray(v)) return v; try { const j = JSON.parse(v); return Array.isArray(j) ? j : null; } catch { return null; } };

// Pure: one categories_for_domain response -> the top category path (array of codes) or null.
export function topCategoryPath(res) {
  const items = res?.result?.[0]?.items || [];
  if (!items.length || !Array.isArray(items[0].categories) || !items[0].categories.length) return null;
  return items[0].categories.map(String);
}

export async function cachedCategories(workspaceId, domains) {
  const out = new Map();
  const list = [...new Set((domains || []).map((d) => normHost(d)).filter(Boolean))];
  if (!list.length) return out;
  const rows = await q(`SELECT domain, categories FROM backlink_refdomain_categories WHERE workspace_id = ? AND domain IN (${list.map(() => '?').join(',')})`, [workspaceId, ...list]);
  for (const r of rows) out.set(r.domain, parse(r.categories));
  return out;
}

export async function saveCategories(workspaceId, domain, categories) {
  await q(`INSERT INTO backlink_refdomain_categories (workspace_id, domain, categories) VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE categories = VALUES(categories), fetched_at = NOW()`,
  [workspaceId, normHost(domain), categories ? JSON.stringify(categories) : null]);
}

// Fill the cache for domains that lack a row. Paid: one Labs call per missing domain, stopped by the
// run's remaining budget and a per-run cap. Returns { filled, calls, cost }.
export async function ensureCategories(workspaceId, domains, dfs, { budgetUsd = Infinity, spent = 0, maxNew = 25 } = {}) {
  const want = [...new Set((domains || []).map((d) => normHost(d)).filter(Boolean))];
  const have = await cachedCategories(workspaceId, want);
  const missing = want.filter((d) => !have.has(d)).slice(0, maxNew);
  let filled = 0; let calls = 0; let cost = 0;
  for (const domain of missing) {
    if (spent + cost + CATEGORY_COST > budgetUsd) break;
    try {
      const r = await dfs.call(CATEGORIES_ENDPOINT, { target: domain, location_code: 2840, language_code: 'en', limit: 5 }, { ttlDays: 30 });
      calls++;
      cost += Number(r.cost) || 0;
      await saveCategories(workspaceId, domain, topCategoryPath(r));
      filled++;
    } catch { /* one bad domain never stops the run; it stays unclassified */ }
  }
  return { filled, calls, cost: Math.round(cost * 10000) / 10000 };
}

// The profile itself: category paths over the target's LIVE referring domains, from the cache only ($0).
// -> [{ path: 'a › b › c', domains, links }] sorted by domains desc, plus the unclassified count.
export async function categoriesProfile(workspaceId, target, { limit = 100 } = {}) {
  const rows = await q(`SELECT source_domain, COUNT(*) AS links FROM backlinks
    WHERE workspace_id = ? AND target = ? AND status = 'live' AND source_url NOT LIKE 'domain:%'
    GROUP BY source_domain`, [workspaceId, normHost(target)]);
  const cats = await cachedCategories(workspaceId, rows.map((r) => r.source_domain));
  const byPath = new Map();
  let uncached = 0, withoutMatch = 0;
  for (const r of rows) {
    const path = cats.get(r.source_domain);
    if (!path?.length) {
      if (cats.has(r.source_domain)) withoutMatch++;
      else uncached++;
      continue;
    }
    const key = path.join(' › ');
    const cur = byPath.get(key) || { path: key, domains: 0, links: 0 };
    cur.domains++; cur.links += Number(r.links);
    byPath.set(key, cur);
  }
  return {
    rows: [...byPath.values()].sort((a, b) => b.domains - a.domains || b.links - a.links || a.path.localeCompare(b.path)).slice(0, limit),
    unclassified: uncached + withoutMatch, uncached, withoutMatch, referringDomains: rows.length,
  };
}
