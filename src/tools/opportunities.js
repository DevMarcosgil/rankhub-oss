// Opportunity scoring (lane 8, HANDOFF gap 2; Playbook > Decision Rules). Feeds the Opportunities tab on
// /reports/discoveries and the weekly task list stored beside it. Every input is already on disk ($0):
//   1. Labs ranked_keywords responses for the project domain that are still in api_cache (Organic Rankings,
//      Domain Overview and the Playbook runs write them),
//   2. Keyword Gap (Labs domain_intersection) responses in api_cache where the project domain is one side,
//   3. Position Tracking: the latest rank_runs row per tracked keyword + its keywords.volume / difficulty.
// Nothing here calls DataForSEO. A keyword with no volume or no KD is listed as unscored, never guessed.
import { q, one } from '../db.js';
import { extractResult, isGotoUrl } from '../data/dataforseo.js';
import { fromLabsItem } from '../engines/difficulty.js';
import { serviceAreaOf, outOfAreaCity, OUT_OF_AREA_FACTOR } from '../engines/service-area.js';

export const RANKED_ENDPOINT = 'dataforseo_labs/google/ranked_keywords/live';
export const GAP_ENDPOINT = 'dataforseo_labs/google/domain_intersection/live';
export const CACHE_DAYS = 30; // a cached Labs response older than this is ignored (rankings move)
export const TOP_N = 50;
export const WEEKLY_MAX = 5;
export const TASK_STATUSES = ['planned', 'doing', 'done', 'dropped'];
export const DEFAULT_GATE = 'Re-check the keyword in Position Tracking 14 days after the change ships; keep the change only if the position held or improved.';

export const SCORE_FORMULA = 'Score = volume x (1 - KD/100) x position bonus / effort. Position bonus: current position 4-10 x3, 11-20 x2, anything else (21+, or not ranking) x1. Effort 1-3: 1 = on-page change to a URL that already ranks in the top 20; 2 = a page of ours exists (it ranks, but below 20) and needs real rework; 3 = no page of ours ranks, so a new page is needed. Keywords already in positions 1-3 are left out (nothing to gain from a re-write). A keyword missing volume or KD is listed as unscored instead of guessed. Service area (D-413): a keyword that names a city outside the project\'s service area (settings.service_areas cities, else the built-in market list, plus saved local markets) is multiplied by ' + OUT_OF_AREA_FACTOR + ' and labelled out of area, so it sinks below in-area work instead of disappearing.';

export function positionBonus(pos) {
  const p = Number(pos);
  if (!pos || !Number.isFinite(p)) return 1;
  if (p >= 4 && p <= 10) return 3;
  if (p >= 11 && p <= 20) return 2;
  return 1;
}

// 1 = on-page change to an existing ranking URL (top 20); 2 = existing page, not ranking meaningfully; 3 = new page.
export function effortFor({ position, url }) {
  if (url && position != null && Number(position) <= 20) return 1;
  if (url) return 2;
  return 3;
}

export function scoreOf({ volume, kd, position, effort }) {
  if (volume == null || kd == null) return null;
  const e = Math.min(3, Math.max(1, Number(effort) || 1));
  const s = (Number(volume) * (1 - Math.min(100, Math.max(0, Number(kd))) / 100) * positionBonus(position)) / e;
  return Math.round(s * 100) / 100;
}

export function suggestedAction({ keyword, url, position, effort }) {
  const kw = `"${keyword}"`;
  if (effort === 1 && position >= 4 && position <= 10) return `Tighten the title, H1 and opening paragraph of ${url} around ${kw}, then add 2-3 internal links to it with that anchor.`;
  if (effort === 1) return `Expand ${url} with a section that answers ${kw} (H2 + direct answer), and link to it from related pages.`;
  if (effort === 2) return `Re-work ${url} for ${kw}: run the On-Page Checker, close the gaps against the top 10, then request indexing.`;
  return `No page of ours ranks for ${kw}: write a new page targeting it (start from the SEO Brief Generator).`;
}

export function expectedEffect({ position, effort, volume }) {
  const vol = volume != null ? ` (${volume}/mo searches)` : '';
  if (effort === 1 && position >= 4 && position <= 10) return `Move from #${position} into the top 3${vol}.`;
  if (effort === 1) return `Move from #${position} onto page one${vol}.`;
  if (effort === 2) return `Move the page from #${position} into the top 20${vol}.`;
  return `A new page that enters the top 20${vol}.`;
}

const norm = (k) => String(k || '').trim().toLowerCase().replace(/\s+/g, ' ');
const pj = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const cleanDomain = (d) => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');

function labsKw(kd) {
  const d = fromLabsItem(kd);
  return { keyword: kd?.keyword, volume: kd?.keyword_info?.search_volume ?? null, kd: d.kd ?? null };
}

// Rows from the cached ranked_keywords responses (newest response per domain wins).
export function rowsFromRanked(responses) {
  const out = [];
  for (const raw of responses) {
    for (const it of extractResult(raw)?.[0]?.items || []) {
      const se = it.ranked_serp_element?.serp_item || {};
      const k = labsKw(it.keyword_data);
      if (!k.keyword) continue;
      out.push({ ...k, position: se.rank_group ?? null, url: se.url || null, source: 'ranked' });
    }
  }
  return out;
}

// Rows from cached domain_intersection responses. target2 = us and intersections false -> missing (competitor ranks,
// we do not); target1 = us -> we rank (first_domain_serp_element is ours).
export function rowsFromGap(entries, domain) {
  const out = [];
  for (const { params, raw } of entries) {
    const p = pj(params) || {};
    const t1 = cleanDomain(p.target1);
    const t2 = cleanDomain(p.target2);
    for (const it of extractResult(raw)?.[0]?.items || []) {
      const k = labsKw(it.keyword_data);
      if (!k.keyword) continue;
      if (t1 === domain) {
        const se = it.first_domain_serp_element || {};
        out.push({ ...k, position: se.rank_group ?? null, url: se.url || null, source: 'gap', competitor: t2 });
      } else if (t2 === domain && p.intersections === false) {
        const se = it.first_domain_serp_element || {};
        out.push({ ...k, position: null, url: null, source: 'gap', competitor: t1, theirPos: se.rank_group ?? null });
      }
    }
  }
  return out;
}

// Merge per keyword: the best (lowest) position with its URL wins; volume / KD from any source that has them.
export function mergeRows(rows) {
  const by = new Map();
  for (const r of rows) {
    const k = norm(r.keyword);
    if (!k) continue;
    const cur = by.get(k);
    if (!cur) { by.set(k, { ...r, keyword: k, sources: new Set([r.source]) }); continue; }
    cur.sources.add(r.source);
    if (cur.volume == null && r.volume != null) cur.volume = r.volume;
    if (cur.kd == null && r.kd != null) cur.kd = r.kd;
    if (r.position != null && (cur.position == null || r.position < cur.position)) { cur.position = r.position; cur.url = r.url || cur.url; }
    if (!cur.url && r.url) cur.url = r.url;
    if (!cur.competitor && r.competitor) cur.competitor = r.competitor;
  }
  return [...by.values()].map((r) => ({ ...r, sources: [...r.sources].sort().join(', ') }));
}

export function scoreRows(rows, { top = TOP_N, area = null } = {}) {
  const scored = [];
  const unscored = [];
  let skippedTop3 = 0;
  for (const r of rows) {
    if (r.position != null && r.position <= 3) { skippedTop3++; continue; }
    const effort = effortFor(r);
    const row = { ...r, effort, bonus: positionBonus(r.position), score: scoreOf({ ...r, effort }) };
    const away = area ? outOfAreaCity(r.keyword, area) : null;
    if (away) { row.outOfArea = away; row.areaFactor = OUT_OF_AREA_FACTOR; if (row.score != null) row.score = Math.round(row.score * OUT_OF_AREA_FACTOR * 100) / 100; }
    row.action = suggestedAction(row);
    row.effect = expectedEffect(row);
    (row.score == null ? unscored : scored).push(row);
  }
  scored.sort((a, b) => b.score - a.score || (b.volume || 0) - (a.volume || 0));
  return { top: scored.slice(0, top), scoredCount: scored.length, unscored, skippedTop3, outOfArea: scored.filter((r) => r.outOfArea).length };
}

// ---------- loaders ($0, DB only) ----------
export async function loadSources(project) {
  const domain = cleanDomain(project.domain);
  const cacheRows = await q(
    `SELECT endpoint, params, response, fetched_at FROM api_cache WHERE endpoint IN (?, ?) AND fetched_at >= DATE_SUB(NOW(), INTERVAL ${CACHE_DAYS} DAY)
       AND (JSON_UNQUOTE(JSON_EXTRACT(params, '$.target')) = ? OR JSON_UNQUOTE(JSON_EXTRACT(params, '$.target1')) = ? OR JSON_UNQUOTE(JSON_EXTRACT(params, '$.target2')) = ?)
     ORDER BY fetched_at DESC LIMIT 40`,
    [RANKED_ENDPOINT, GAP_ENDPOINT, domain, domain, domain],
  );
  const ranked = cacheRows.filter((r) => r.endpoint === RANKED_ENDPOINT && !(pj(r.params) || {}).historical_serp_mode);
  const gap = cacheRows.filter((r) => r.endpoint === GAP_ENDPOINT);
  const rankedRows = rowsFromRanked(ranked.slice(0, 3).map((r) => pj(r.response)));
  const gapRows = rowsFromGap(gap.map((r) => ({ params: r.params, raw: pj(r.response) })), domain);
  const tracked = await q(
    `SELECT k.keyword, k.volume, k.difficulty, rr.position, rr.url, rr.run_date FROM keywords k
       LEFT JOIN rank_runs rr ON rr.keyword_id = k.id AND rr.run_date = (SELECT MAX(run_date) FROM rank_runs WHERE keyword_id = k.id)
     WHERE k.project_id = ?`,
    [project.id],
  );
  // D-473: a Google goto link stored before 2026-11-14 is not our page; the row keeps its position with no url.
  const trackedRows = tracked.map((t) => ({ keyword: t.keyword, volume: t.volume ?? null, kd: t.difficulty ?? null, position: t.position ?? null, url: t.url && !isGotoUrl(t.url) ? t.url : null, source: 'tracking' }));
  const fetched = cacheRows.map((r) => new Date(r.fetched_at).getTime());
  return {
    rows: [...rankedRows, ...gapRows, ...trackedRows],
    counts: { ranked: rankedRows.length, gap: gapRows.length, tracking: trackedRows.length, rankedResponses: Math.min(ranked.length, 3), gapResponses: gap.length },
    newest: fetched.length ? new Date(Math.max(...fetched)) : null,
    oldest: fetched.length ? new Date(Math.min(...fetched)) : null,
  };
}

export async function areaFor(project) {
  const markets = await q('SELECT location_code FROM project_markets WHERE project_id = ? ORDER BY position', [project.id]).catch(() => []);
  return serviceAreaOf(project, { markets: markets.map((m) => Number(m.location_code)) });
}

export async function opportunitiesFor(project) {
  const src = await loadSources(project);
  const merged = mergeRows(src.rows);
  const area = await areaFor(project);
  return { ...scoreRows(merged, { area }), merged: merged.length, area: [...area], ...src };
}

// ---------- weekly task list ----------
export function weekStart(d = new Date()) {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
}

export async function listTasks(project, week = weekStart()) {
  return q('SELECT * FROM weekly_tasks WHERE project_id = ? AND week_start = ? ORDER BY id', [project.id, week]);
}

export async function addTask(workspace, project, t, week = weekStart()) {
  const n = await one('SELECT COUNT(*) AS n FROM weekly_tasks WHERE project_id = ? AND week_start = ? AND status <> "dropped"', [project.id, week]);
  if (Number(n?.n || 0) >= WEEKLY_MAX) return { ok: false, error: `This week already has ${WEEKLY_MAX} tasks. Finish or drop one first.` };
  const dup = t.keyword ? await one('SELECT id FROM weekly_tasks WHERE project_id = ? AND week_start = ? AND keyword = ?', [project.id, week, t.keyword]) : null;
  if (dup) return { ok: false, error: `"${t.keyword}" is already on this week's list.` };
  const change = String(t.change || '').trim().slice(0, 500);
  if (!change) return { ok: false, error: 'A task needs a change.' };
  const r = await q('INSERT INTO weekly_tasks (workspace_id, project_id, week_start, page, change_text, keyword, expected_effect, owner, gate, status, score) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, "planned", ?)', [
    workspace.id, project.id, week, t.page ? String(t.page).slice(0, 1024) : null, change, t.keyword ? String(t.keyword).slice(0, 255) : null,
    t.effect ? String(t.effect).slice(0, 500) : null, t.owner ? String(t.owner).slice(0, 120) : null, String(t.gate || DEFAULT_GATE).slice(0, 500), t.score == null || t.score === '' ? null : Number(t.score),
  ]);
  return { ok: true, id: r.insertId };
}

export async function setTaskStatus(workspace, id, status) {
  if (!TASK_STATUSES.includes(status)) return { ok: false, error: 'Unknown status.' };
  const r = await q('UPDATE weekly_tasks SET status = ?, updated_at = NOW() WHERE id = ? AND workspace_id = ?', [status, Number(id), workspace.id]);
  return { ok: r.affectedRows > 0 };
}

// ---- r12-seo ----
// BQ-08: /seo/opportunities, one page that lists every kind of work we already have evidence for, from data on disk
// only ($0 on GET and on any request: nothing here can call DataForSEO or queue a job):
//   keyword       scored keyword opportunities (the scoring above),
//   backlink      broken backlinks to reclaim (BQ-10: cached Backlinks lists + the latest crawl),
//   redirect      404s the latest Site Audit crawl found, each with a 301 target,
//   internal-link internal-link opportunities (BQ-09: latest crawl + latest Position Tracking run),
//   technical     Site Audit errors, one row per rule.
// Each row: type, what, why, effort (low / medium / high), source, and a link to the tool that fixes it.
import { registerTool as r12Register } from './registry.js';
import { peek as r12Peek, items as r12Items } from './seo.js';
import { BROKEN_TASK as r12BrokenTask, AUDIT_TASK as r12AuditTask } from './seo-links.js';
import { reclaimRows as r12Reclaim, suggestRedirect as r12Suggest } from '../backlinks/reclaim.js';
import { loadCrawl as r12LoadCrawl } from '../engines/crawler.js';
import { linkOpportunities as r12LinkOpps } from '../engines/internal-links.js';
import { ruleById as r12Rule } from '../engines/rules.js';

export const OPP_TYPES = [
  { key: 'keyword', label: 'Keywords' },
  { key: 'backlink', label: 'Broken backlinks' },
  { key: 'redirect', label: '404s to redirect' },
  { key: 'internal-link', label: 'Internal links' },
  { key: 'technical', label: 'Technical fixes' },
];
const EFFORT_LABEL = { 1: 'low', 2: 'medium', 3: 'high' };
const BL_ENDPOINT = 'backlinks/backlinks/live';
const BL_LIST_TASK = (domain) => ({ target: domain, include_subdomains: true, exclude_internal_backlinks: true, backlinks_status_type: 'live', mode: 'one_per_domain', limit: 100, order_by: ['rank,desc'] });
const pathOfUrl = (u) => { try { return (new URL(u).pathname || '/').replace(/\/+$/, '') || '/'; } catch { return null; } };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// Every row for one project. Pure reads; returns { rows, counts, crawlId, newest, keywordSources }.
export async function opportunityRows(project, { keywordLimit = 25 } = {}) {
  const pid = project.id;
  const domain = cleanDomain(project.domain);
  const rows = [];
  // 1. keywords
  const o = await opportunitiesFor(project);
  for (const r of o.top.slice(0, keywordLimit)) {
    rows.push({
      type: 'keyword', what: r.keyword, why: r.action, effort: EFFORT_LABEL[r.effort] || 'medium',
      source: `keyword scoring (${r.sources || 'rankings'}), score ${r.score}`,
      fix: r.url ? 'On-Page Checker' : 'SEO Brief Generator',
      fixHref: r.url ? `/seo/on-page-checker?url=${encodeURIComponent(r.url)}&keyword=${encodeURIComponent(r.keyword)}&project=${pid}` : `/content/brief-generator?keyword=${encodeURIComponent(r.keyword)}&project=${pid}`,
    });
  }
  // the latest finished crawl feeds rows 2-5
  const crawl = await one('SELECT id, finished_at FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [pid]).catch(() => null);
  const loaded = crawl ? await r12LoadCrawl(crawl.id) : null;
  const pages = loaded?.pages || [];
  const links = loaded?.links || [];
  const dead = new Map(); const live = [];
  for (const p of pages) { const path = pathOfUrl(p.url); if (!path) continue; const st = Number(p.status) || 0; if (st >= 400) dead.set(path, st); else if (st >= 200 && st < 300) live.push(path); }
  // 2. broken backlinks (cached lists only, never fetched here)
  const lists = await Promise.all([r12BrokenTask(domain), BL_LIST_TASK(domain), r12AuditTask(domain)].map((t) => r12Peek(BL_ENDPOINT, t).catch(() => null)));
  const reclaimed = new Set();
  for (const r of r12Reclaim(domain, lists.flatMap((l) => r12Items(l)), { dead, live })) {
    reclaimed.add(r.path);
    rows.push({ type: 'backlink', what: r.target, why: `${plural(r.domains, 'referring domain')} link to a URL that answers ${r.status || 'an error'}. ${r.rule} keeps those links.`, effort: 'low', source: 'cached Backlinks lists + latest crawl', fix: 'Backlinks (reclaim list)', fixHref: `/seo/backlinks?domain=${encodeURIComponent(domain)}&tab=overview&project=${pid}` });
  }
  // 3. 4xx URLs the crawl found that are not already a broken-backlink row
  const inbound = new Map();
  for (const l of links) { if (!Number(l.internal)) continue; const p = pathOfUrl(l.to_url); if (p) inbound.set(p, (inbound.get(p) || 0) + 1); }
  for (const p of pages) {
    const st = Number(p.status) || 0;
    const path = pathOfUrl(p.url);
    if (!path || st < 400 || st >= 500 || reclaimed.has(path)) continue;
    const s = r12Suggest(path, live);
    const n = inbound.get(path) || 0;
    rows.push({ type: 'redirect', what: p.url, why: `Answers ${st}${n ? `; ${plural(n, 'internal link')} point here` : ''}. Redirect 301 ${path} ${s.path} (${s.why}).`, effort: 'low', source: `Site Audit crawl #${crawl.id}`, fix: 'Site Audit', fixHref: `/seo/site-audit?project=${pid}` });
  }
  // 4. internal-link opportunities
  if (pages.length) {
    const ranks = await q(`SELECT r.keyword, r.url, r.position FROM rank_runs r
        JOIN (SELECT keyword_id, MAX(run_date) AS d FROM rank_runs WHERE project_id = ? GROUP BY keyword_id) m ON m.keyword_id = r.keyword_id AND m.d = r.run_date
       WHERE r.project_id = ? AND r.position IS NOT NULL AND r.url IS NOT NULL`, [pid, pid]).catch(() => []);
    for (const x of r12LinkOpps(pages, links, ranks, { limit: 50 })) {
      rows.push({ type: 'internal-link', what: `${x.from} -> ${x.to}`, why: `The page names "${x.keyword}" in its ${x.mentionedIn} but does not link to the page ranking #${x.position} for it. Add a link with "${x.anchor}" as anchor.`, effort: 'low', source: `Site Audit crawl #${crawl.id} + Position Tracking`, fix: 'Site Audit > Internal links', fixHref: `/seo/site-audit?project=${pid}&tab=links` });
    }
  }
  // 5. technical fixes: Site Audit errors, one row per rule
  if (crawl) {
    const errs = await q('SELECT rule_id, COUNT(*) AS n, MIN(url) AS example FROM crawl_issues WHERE crawl_id = ? AND severity = "error" GROUP BY rule_id ORDER BY n DESC, rule_id', [crawl.id]).catch(() => []);
    for (const e of errs) {
      const rule = r12Rule(e.rule_id);
      const n = Number(e.n);
      rows.push({ type: 'technical', what: `${rule?.title || e.rule_id} (${plural(n, 'URL')})`, why: `${rule?.why || 'Site Audit error.'} Fix: ${rule?.fix || 'see Site Audit.'} Example: ${e.example}`, effort: n > 10 ? 'medium' : 'low', source: `Site Audit crawl #${crawl.id}`, fix: 'Site Audit > Issues', fixHref: `/seo/site-audit?project=${pid}&tab=issues&include=${encodeURIComponent(e.rule_id)}` });
    }
  }
  const counts = Object.fromEntries(OPP_TYPES.map((t) => [t.key, rows.filter((r) => r.type === t.key).length]));
  const stamps = [o.newest, crawl?.finished_at, ...lists.filter(Boolean).map((l) => l.fetchedAt)].filter(Boolean).map((d) => new Date(d).getTime());
  return { rows, counts, crawlId: crawl?.id || null, newest: stamps.length ? new Date(Math.max(...stamps)) : null, keywordSources: o.counts };
}

r12Register('seo/opportunities', async ({ project, input, req }) => {
  if (!project) return { state: 'empty', message: 'Pick a project: opportunities are listed per project domain.' };
  const want = String(input?.tab || req?.query?.tab || 'all');
  const type = OPP_TYPES.some((t) => t.key === want) ? want : 'all';
  const all = await opportunityRows(project);
  const shown = type === 'all' ? all.rows : all.rows.filter((r) => r.type === type);
  const label = Object.fromEntries(OPP_TYPES.map((t) => [t.key, t.label]));
  const base = `/seo/opportunities?project=${project.id}`;
  const missing = [];
  if (!all.crawlId) missing.push('no finished Site Audit crawl (404s, internal links and technical rows need one)');
  if (!(all.keywordSources.ranked + all.keywordSources.gap + all.keywordSources.tracking)) missing.push('no ranking data on disk (Organic Rankings, Keyword Gap or Position Tracking)');
  return {
    state: all.rows.length ? 'ok' : 'empty',
    message: all.rows.length ? undefined : `Nothing on disk to suggest yet for ${project.domain}: ${missing.join('; ') || 'every source is clean'}.`,
    actions: all.crawlId ? undefined : [{ label: 'Open Site Audit', href: `/seo/site-audit?project=${project.id}` }],
    tabs: [{ key: 'all', label: 'All', count: all.rows.length, href: base }, ...OPP_TYPES.map((t) => ({ key: t.key, label: t.label, count: all.counts[t.key], href: `${base}&tab=${t.key}` }))],
    kpis: OPP_TYPES.map((t) => ({ label: t.label, value: all.counts[t.key] })),
    tables: [{
      title: type === 'all' ? `Opportunities: ${project.domain} (${shown.length})` : `${label[type]} (${shown.length})`,
      columns: [{ key: 'typeLabel', label: 'Type', kind: 'chip' }, { key: 'what', label: 'What' }, { key: 'why', label: 'Why' }, { key: 'effort', label: 'Effort', kind: 'chip' }, { key: 'source', label: 'Source' }, { key: 'fix', label: 'Fix it in', link: 'fixHref' }],
      rows: shown.map((r) => ({ ...r, typeLabel: label[r.type] })),
      note: missing.length ? `Missing: ${missing.join('; ')}.` : undefined,
    }],
    source: { name: 'RankHub database: api_cache (cached Labs + Backlinks responses), crawls / crawl_pages / crawl_links / crawl_issues, rank_runs', fetchedAt: all.newest || new Date(), cost: 0, cached: true },
    computed: `Read from data already stored; this page never calls DataForSEO or starts a crawl. Keywords: ${SCORE_FORMULA} Top 25 shown. Broken backlinks: cached Backlinks lists (broken list, one-per-domain list, audit list) whose target on ${project.domain} answers 4xx/5xx, with the 301 target from the latest crawl. 404s: crawled URLs answering 4xx that are not already a broken-backlink row. Internal links: a crawled page that names a tracked keyword in its title, H1 or meta description without linking to the page that ranks for it. Technical: Site Audit errors grouped per rule. Effort: low = one change in one place (a redirect, a link, a title); medium = many URLs or a rework; high = a new page.`,
  };
});
