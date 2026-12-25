// src/seo/aiseo-query-fanout.js — Parity #4 (AI-SEO Workbench) + 2026 GEO lead:
// Persists real extracted `fan_out_queries` from AI runs (closing Pack 5 #664's gap),
// classifies them into the 6 GEO fan-out families, and maps coverage against owned pages
// without inventing queries or fake win probabilities.

import crypto from 'node:crypto';
import { q } from '../db.js';
import { fail } from '../crm/store.js';

export const FANOUT_FAMILIES = Object.freeze([
  'reformulation',
  'related',
  'implicit',
  'comparative',
  'entity_expansion',
  'local_personalized',
]);

export function hashSubQuery(text) {
  return crypto.createHash('sha256').update(String(text || '').trim().toLowerCase()).digest('hex');
}

/**
 * Deterministic 6-family classifier for AI search fan-out queries.
 */
export function classifyFanoutFamily(subQuery, { parentPrompt = '', brandName = '', areas = [] } = {}) {
  const s = String(subQuery || '').trim().toLowerCase();
  const p = String(parentPrompt || '').trim().toLowerCase();
  if (!s) return 'related';

  if (/\b(vs\.?|versus|compare|comparison|alternative|better than|best\s+\w+\s+or)\b/.test(s)) {
    return 'comparative';
  }
  const lowerAreas = (areas || []).map((a) => String(a || '').trim().toLowerCase()).filter((a) => a.length >= 3);
  if (/\b(near me|local|in\s+[a-z]+\s+(ky|fl|oh|tn|tx|ca|ny)|county|zip)\b/.test(s) || lowerAreas.some((a) => s.includes(a))) {
    return 'local_personalized';
  }
  const cleanBrand = String(brandName || '').trim().toLowerCase();
  if ((cleanBrand && cleanBrand.length >= 3 && s.includes(cleanBrand)) || /\b(reviews?|bbb|license|licensed|insured|warranty|certif)\b/.test(s)) {
    return 'entity_expansion';
  }
  if (/\b(cost|price|pricing|how much|average|timeline|how long|lifespan|requirements?|permit|insurance cover)\b/.test(s)) {
    return 'implicit';
  }

  // High token overlap with parent prompt -> reformulation
  const tokens = (txt) => new Set(txt.replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length >= 3));
  const pt = tokens(p);
  const st = tokens(s);
  if (pt.size > 0 && st.size > 0) {
    let overlap = 0;
    for (const w of st) if (pt.has(w)) overlap += 1;
    if (overlap / Math.min(pt.size, st.size) >= 0.65) return 'reformulation';
  }

  return 'related';
}

/**
 * Matches a fan-out sub-query against owned pages ({ url, title, h1, headings }) using
 * meaningful token overlap. Returns the best matching owned URL or '' if uncovered.
 */
export function matchOwnedPageForSubQuery(subQuery, ownedPages = []) {
  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'how', 'when', 'where', 'does', 'are', 'best', 'near']);
  const qTokens = [...new Set(
    String(subQuery || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !stop.has(w)),
  )];
  if (!qTokens.length) return { covered: false, matched_url: '', score: 0 };

  let bestUrl = '';
  let bestRatio = 0;
  for (const page of ownedPages || []) {
    const haystack = [page.url, page.title, page.h1, ...(page.headings || [])]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!haystack) continue;
    let hits = 0;
    for (const tok of qTokens) if (haystack.includes(tok)) hits += 1;
    const ratio = hits / qTokens.length;
    if (ratio > bestRatio) {
      bestRatio = ratio;
      bestUrl = String(page.url || '');
    }
  }

  const covered = bestRatio >= 0.6;
  return {
    covered,
    matched_url: covered ? bestUrl : '',
    score: Math.round(bestRatio * 100),
  };
}

/**
 * Builds a complete Fan-Out Coverage Report from stored fan-out rows + owned pages.
 */
export function buildFanoutCoverageReport(rows = [], ownedPages = [], context = {}) {
  const seen = new Map();
  for (const r of rows) {
    const sub = String(r.sub_query || r || '').trim();
    if (!sub) continue;
    const key = sub.toLowerCase();
    const existing = seen.get(key);
    if (existing) {
      existing.count += 1;
      if (r.engine && !existing.engines.includes(r.engine)) existing.engines.push(r.engine);
      continue;
    }
    const family = r.family || classifyFanoutFamily(sub, {
      parentPrompt: r.parent_prompt || context.parentPrompt || '',
      brandName: context.brandName || '',
      areas: context.areas || [],
    });
    const match = matchOwnedPageForSubQuery(sub, ownedPages);
    seen.set(key, {
      sub_query: sub,
      family,
      count: 1,
      engines: r.engine ? [r.engine] : [],
      covered: match.covered,
      matched_url: match.matched_url,
      match_score: match.score,
    });
  }

  const items = [...seen.values()].sort((a, b) => Number(a.covered) - Number(b.covered) || b.count - a.count);
  const coveredCount = items.filter((i) => i.covered).length;
  const byFamily = Object.fromEntries(FANOUT_FAMILIES.map((f) => [f, { total: 0, uncovered: 0 }]));
  for (const it of items) {
    if (!byFamily[it.family]) byFamily[it.family] = { total: 0, uncovered: 0 };
    byFamily[it.family].total += 1;
    if (!it.covered) byFamily[it.family].uncovered += 1;
  }

  return {
    total_sub_queries: items.length,
    covered_count: coveredCount,
    uncovered_count: items.length - coveredCount,
    coverage_pct: items.length ? Math.round((coveredCount / items.length) * 1000) / 10 : 0,
    by_family: byFamily,
    items,
  };
}

/**
 * Persists real provider-extracted `fan_out_queries` for an `ai_run_id` idempotently.
 */
export async function storeRunFanoutQueries(scope, { aiRunId, engine = '', parentPrompt = '', subQueries = [], ownedPages = [], brandName = '', areas = [] }) {
  const { workspaceId, projectId } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  if (!Number.isInteger(Number(aiRunId)) || Number(aiRunId) <= 0) fail(400, 'Valid aiRunId is required');

  let inserted = 0;
  for (const raw of subQueries || []) {
    const sub = String(raw || '').trim().slice(0, 500);
    if (sub.length < 3) continue;
    const hash = hashSubQuery(sub);
    const family = classifyFanoutFamily(sub, { parentPrompt, brandName, areas });
    const match = matchOwnedPageForSubQuery(sub, ownedPages);
    const res = await q(
      `INSERT IGNORE INTO ai_run_fanout_queries
        (workspace_id, project_id, ai_run_id, engine, parent_prompt, sub_query, sub_query_hash, family, matched_url, covered)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        workspaceId,
        projectId,
        Number(aiRunId),
        String(engine || '').slice(0, 40),
        String(parentPrompt || '').slice(0, 500),
        sub,
        hash,
        family,
        match.matched_url.slice(0, 500),
        match.covered ? 1 : 0,
      ],
    );
    if (Number(res?.affectedRows || 0) > 0) inserted += 1;
  }
  return { inserted };
}

export async function listStoredFanoutQueries(scope, { limit = 200 } = {}) {
  const cap = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)));
  return q(
    `SELECT id, ai_run_id, engine, parent_prompt, sub_query, family, matched_url, covered, created_at
       FROM ai_run_fanout_queries
      WHERE workspace_id=? AND project_id=?
      ORDER BY created_at DESC
      LIMIT ${cap}`,
    [scope.workspaceId, scope.projectId],
  );
}
