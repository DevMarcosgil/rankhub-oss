// src/seo/aiseo-bot-rollup.js — Parity #4 + 2026 Bot Analytics:
// Classifies AI crawler hits from stored `log_hits` into Search/Citation vs User-Browse
// vs Training crawlers, and joins against stored `ai_runs` cited URLs to expose
// "Crawled by AI but Never Cited" pages.

import crypto from 'node:crypto';
import { q } from '../db.js';
import { fail } from '../crm/store.js';

export const BOT_PATTERNS = Object.freeze([
  { name: 'OAI-SearchBot', botClass: 'search_citation', re: /oai-searchbot/i },
  { name: 'ChatGPT-User', botClass: 'user_browse', re: /chatgpt-user/i },
  { name: 'GPTBot', botClass: 'training', re: /gptbot/i },
  { name: 'PerplexityBot', botClass: 'search_citation', re: /perplexitybot/i },
  { name: 'Perplexity-User', botClass: 'user_browse', re: /perplexity-user/i },
  { name: 'Claude-SearchBot', botClass: 'search_citation', re: /claude-searchbot/i },
  { name: 'Claude-User', botClass: 'user_browse', re: /claude-user/i },
  { name: 'ClaudeBot', botClass: 'training', re: /claudebot|anthropic-ai/i },
  { name: 'Google-Extended', botClass: 'training', re: /google-extended/i },
  { name: 'Applebot-Extended', botClass: 'training', re: /applebot-extended/i },
  { name: 'CCBot', botClass: 'training', re: /ccbot/i },
]);

export function classifyAiBotUserAgent(ua = '') {
  const s = String(ua || '');
  for (const p of BOT_PATTERNS) {
    if (p.re.test(s)) return { bot_name: p.name, bot_class: p.botClass };
  }
  return null;
}

export function normalizeUrlPath(rawUrlOrPath = '') {
  const s = String(rawUrlOrPath || '').trim();
  if (!s) return '/';
  try {
    if (/^https?:\/\//i.test(s)) return new URL(s).pathname || '/';
  } catch {
    // fall through
  }
  return s.split('?')[0] || '/';
}

/**
 * Pure rollup joining raw log hits ({ ua|bot, path, hits }) against cited URLs from `ai_runs`.
 * Surfaces top AI bots by class and "Crawled by Search Bots, Never Cited" pages.
 */
export function buildAiBotFunnel(logRows = [], citedUrls = []) {
  const citedCounts = new Map();
  for (const u of citedUrls || []) {
    const p = normalizeUrlPath(u);
    citedCounts.set(p, (citedCounts.get(p) || 0) + 1);
  }

  const byBot = new Map();
  const byClass = { search_citation: 0, user_browse: 0, training: 0 };
  const byPath = new Map();

  for (const row of logRows || []) {
    const info = classifyAiBotUserAgent(row.ua || row.bot || row.bot_name || '');
    if (!info) continue;
    const hits = Math.max(1, Math.floor(Number(row.hits || 1)));
    const p = normalizeUrlPath(row.path || row.url || '/');

    byClass[info.bot_class] = (byClass[info.bot_class] || 0) + hits;

    const b = byBot.get(info.bot_name) || { bot_name: info.bot_name, bot_class: info.bot_class, hits: 0, paths: new Set() };
    b.hits += hits;
    b.paths.add(p);
    byBot.set(info.bot_name, b);

    const rec = byPath.get(p) || { path: p, search_hits: 0, browse_hits: 0, training_hits: 0, cited_count: citedCounts.get(p) || 0 };
    if (info.bot_class === 'search_citation') rec.search_hits += hits;
    else if (info.bot_class === 'user_browse') rec.browse_hits += hits;
    else rec.training_hits += hits;
    byPath.set(p, rec);
  }

  const bots = [...byBot.values()]
    .map((b) => ({ bot_name: b.bot_name, bot_class: b.bot_class, hits: b.hits, unique_pages: b.paths.size }))
    .sort((a, b) => b.hits - a.hits);

  const pages = [...byPath.values()].sort((a, b) => (b.search_hits + b.browse_hits) - (a.search_hits + a.browse_hits));
  const crawledNeverCited = pages.filter((p) => p.search_hits > 0 && p.cited_count === 0);

  return {
    total_ai_hits: byClass.search_citation + byClass.user_browse + byClass.training,
    by_class: byClass,
    bots,
    pages,
    crawled_never_cited: crawledNeverCited,
  };
}

export async function upsertBotDailyRollup(scope, { day, botName, botClass = 'other', path = '/', hits = 0, citedInRuns = 0 }) {
  const { workspaceId, projectId } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  const normPath = normalizeUrlPath(path).slice(0, 500);
  const pathHash = crypto.createHash('sha256').update(normPath).digest('hex');

  await q(
    `INSERT INTO aiseo_bot_daily_rollups
      (workspace_id, project_id, day, bot_name, bot_class, path, path_hash, hits, cited_in_runs)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       hits=VALUES(hits),
       cited_in_runs=VALUES(cited_in_runs)`,
    [workspaceId, projectId, String(day).slice(0, 10), String(botName).slice(0, 64), botClass, normPath, pathHash, Math.max(0, Math.floor(Number(hits) || 0)), Math.max(0, Math.floor(Number(citedInRuns) || 0))],
  );
}
