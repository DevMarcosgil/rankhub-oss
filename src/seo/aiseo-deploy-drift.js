// src/seo/aiseo-deploy-drift.js — Parity #4 + claude-seo drift_baseline/drift_compare port:
// Snapshots a page's SEO + AI-citability elements and detects regressions after a site deploy
// (e.g. accidental noindex, lost JSON-LD schema, stripped opening answer, missing author/date).

import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';

export function hashUrl(url) {
  return crypto.createHash('sha256').update(String(url || '').trim().toLowerCase()).digest('hex');
}

function stripTags(html) {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractSchemaTypes(html) {
  const types = new Set();
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    try {
      const parsed = JSON.parse(m[1]);
      const visit = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) { node.forEach(visit); return; }
        if (node['@type']) {
          const t = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
          t.forEach((x) => types.add(String(x)));
        }
        if (node['@graph']) visit(node['@graph']);
      };
      visit(parsed);
    } catch {
      // Ignore invalid JSON-LD blocks
    }
  }
  return [...types].sort();
}

/**
 * Extracts deterministic SEO + AI-citability fingerprint from raw HTML.
 */
export function extractCitabilitySnapshot(url, html = '') {
  const raw = String(html || '');
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const h1Match = raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const canonicalMatch = raw.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)
    || raw.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
  const robotsMatch = raw.match(/<meta[^>]+name=["']robots["'][^>]+content=["']([^"']+)["']/i)
    || raw.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']robots["']/i);
  const authorMeta = /<meta[^>]+name=["']author["'][^>]+content=["'][^"']{2,}["']/i.test(raw)
    || /"author"\s*:\s*\{[^}]*"name"/i.test(raw);
  const hasDate = /<time[^>]+datetime=["']\d{4}-\d{2}-\d{2}/i.test(raw)
    || /"(datePublished|dateModified)"\s*:\s*"\d{4}-\d{2}-\d{2}/i.test(raw);

  const schemaTypes = extractSchemaTypes(raw);
  const hasSpeakable = schemaTypes.includes('SpeakableSpecification') || /"speakable"\s*:/i.test(raw);
  const visibleWords = stripTags(raw).split(/\s+/).filter(Boolean).length;

  // First paragraph word count (proxy for opening answer block)
  const firstP = raw.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
  const openingWords = firstP ? stripTags(firstP[1]).split(/\s+/).filter(Boolean).length : 0;

  return {
    url: String(url || ''),
    title: titleMatch ? stripTags(titleMatch[1]) : '',
    h1: h1Match ? stripTags(h1Match[1]) : '',
    canonical: canonicalMatch ? canonicalMatch[1].trim() : '',
    robots: robotsMatch ? robotsMatch[1].trim().toLowerCase() : '',
    noindex: /noindex/i.test(robotsMatch ? robotsMatch[1] : ''),
    schema_types: schemaTypes,
    has_speakable: hasSpeakable,
    has_author: authorMeta,
    has_date: hasDate,
    visible_words: visibleWords,
    opening_words: openingWords,
  };
}

/**
 * Compares a baseline snapshot against a current snapshot and returns ranked regressions.
 */
export function diffCitabilitySnapshots(baseline, current) {
  const regressions = [];
  if (!baseline || !current) return { ok: true, regressions };

  if (!baseline.noindex && current.noindex) {
    regressions.push({ rule: 'noindex_added', severity: 'critical', detail: `Meta robots added noindex ("${current.robots}").` });
  }
  if (baseline.canonical && baseline.canonical !== current.canonical) {
    regressions.push({ rule: 'canonical_changed', severity: 'high', detail: `Canonical changed from "${baseline.canonical}" to "${current.canonical || '(none)'}".` });
  }
  if (baseline.title && !current.title) {
    regressions.push({ rule: 'title_dropped', severity: 'high', detail: `Title tag removed (was "${baseline.title}").` });
  }
  if (baseline.h1 && !current.h1) {
    regressions.push({ rule: 'h1_dropped', severity: 'high', detail: `H1 heading removed (was "${baseline.h1}").` });
  }
  const droppedSchemas = (baseline.schema_types || []).filter((t) => !(current.schema_types || []).includes(t));
  if (droppedSchemas.length) {
    regressions.push({ rule: 'schema_dropped', severity: 'high', detail: `JSON-LD schema types removed: ${droppedSchemas.join(', ')}.` });
  }
  if (baseline.has_speakable && !current.has_speakable) {
    regressions.push({ rule: 'speakable_dropped', severity: 'medium', detail: 'SpeakableSpecification markup was removed.' });
  }
  if (baseline.has_author && !current.has_author) {
    regressions.push({ rule: 'author_dropped', severity: 'medium', detail: 'Author attribution signal was removed.' });
  }
  if (baseline.has_date && !current.has_date) {
    regressions.push({ rule: 'date_dropped', severity: 'medium', detail: 'Published/modified date signal was removed.' });
  }
  if (baseline.visible_words >= 80 && current.visible_words < Math.floor(baseline.visible_words * 0.5)) {
    regressions.push({
      rule: 'ssr_words_collapsed',
      severity: 'critical',
      detail: `Server-rendered words dropped from ${baseline.visible_words} to ${current.visible_words}.`,
    });
  }
  if (baseline.opening_words >= 40 && current.opening_words < 40) {
    regressions.push({
      rule: 'opening_answer_shrunk',
      severity: 'medium',
      detail: `Opening paragraph dropped from ${baseline.opening_words} to ${current.opening_words} words (<40 word citability threshold).`,
    });
  }

  return {
    ok: regressions.length === 0,
    critical_count: regressions.filter((r) => r.severity === 'critical').length,
    high_count: regressions.filter((r) => r.severity === 'high').length,
    regressions,
  };
}

export async function saveDriftSnapshot(scope, url, snapshot, { isBaseline = false } = {}) {
  const { workspaceId, projectId } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  const h = hashUrl(url);
  await q(
    `INSERT INTO aiseo_drift_snapshots (workspace_id, project_id, url, url_hash, snapshot_json, is_baseline)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [workspaceId, projectId, String(url).slice(0, 500), h, JSON.stringify(snapshot), isBaseline ? 1 : 0],
  );
  return { url_hash: h, is_baseline: Boolean(isBaseline) };
}

export async function getBaselineDriftSnapshot(scope, url) {
  const row = await one(
    `SELECT snapshot_json, captured_at
       FROM aiseo_drift_snapshots
      WHERE workspace_id=? AND project_id=? AND url_hash=? AND is_baseline=1
      ORDER BY captured_at DESC
      LIMIT 1`,
    [scope.workspaceId, scope.projectId, hashUrl(url)],
  );
  if (!row) return null;
  try {
    return { snapshot: JSON.parse(row.snapshot_json), captured_at: row.captured_at };
  } catch {
    return null;
  }
}
