// Project home (lane A, G29). Wraps the SEO dashboard: a card strip per project (AI visibility, mentions, site
// health, visibility, organic traffic, keywords, backlinks) and a one-click Set up that queues the site audit and
// rank tracking together.
//
// Everything on the strip is read from RankHub tables or the DataForSEO cache at $0. Nothing here starts a paid
// fetch on page load; that includes the Labs call the base dashboard used to make on its own (it now sees the
// cache only). Set up is the one explicit action and its price is printed next to the button.
import { registerTool, getTool } from './registry.js';
import { q, one } from '../db.js';
import { enqueue } from '../jobs.js';
import { planFor } from '../plans.js';
import { PRICE_ESTIMATE } from '../data/dataforseo.js';
import { LANGUAGE } from '../data/locations.js';
import { pageLimitFor } from '../engines/crawler.js';
import { todayUtc } from '../jobs/rank_check.js';
import { E, peek, first, r0, labsLocation } from './seo.js';
import { overviewSummaryTask } from './seo-domain.js';
import { BACKLINKS_SUMMARY_TASK } from './seo-links.js';
import { showPrices, plainPrices } from '../simple/prices.js';
import { buildSeoGuide } from '../simple/seo-guide.js';

const CTR = (p) => (p == null || p < 1 ? 0 : p === 1 ? 0.28 : p === 2 ? 0.15 : p === 3 ? 0.11 : p === 4 ? 0.08 : p === 5 ? 0.07 : p === 6 ? 0.05 : p === 7 ? 0.04 : p <= 9 ? 0.03 : p === 10 ? 0.02 : p <= 20 ? 0.01 : 0);
const SEED_PRICE = PRICE_ESTIMATE['dataforseo_labs/google/keywords_for_site/live'] ?? 0.02;
const SERP_PRICE = PRICE_ESTIMATE['serp/google/organic/live/regular'] ?? 0.002;
const SEED_KEYWORDS = 15;

export function setupPriceNote(hasKeywords) {
  const seed = hasKeywords ? 0 : SEED_PRICE;
  const rank = SEED_KEYWORDS * SERP_PRICE;
  return { seed, rank: Math.round(rank * 1000) / 1000, total: Math.round((seed + rank) * 1000) / 1000, text: hasKeywords ? `Site audit is free; rank checks are about $${SERP_PRICE} per tracked keyword per day.` : `Site audit is free; seeding ${SEED_KEYWORDS} starter keywords is about $${SEED_PRICE}; the first rank check is about $${SERP_PRICE} per keyword (about $${Math.round(rank * 1000) / 1000} for ${SEED_KEYWORDS}).` };
}

// Queue audit + keyword seed (only when none are tracked) + first rank check, in that order so one tick runs them in order.
export async function setupProject(project, workspace, plan) {
  const out = { jobs: {}, seeded: false };
  out.jobs.audit = await enqueue('site_audit', { key: `audit:${project.id}`, projectId: project.id, pageLimit: pageLimitFor(plan) }, { workspaceId: workspace.id, dedupe: true });
  const kw = await one('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [project.id]);
  if (Number(kw.n) === 0) {
    out.jobs.seed = await enqueue('seed_keywords', { key: `seed:${project.id}`, projectId: project.id, domain: project.domain, locationCode: project.location_code }, { workspaceId: workspace.id, dedupe: true });
    out.seeded = true;
  }
  const date = todayUtc();
  out.jobs.rank = await enqueue('rank_check', { key: `rank:${project.id}:${date}`, projectId: project.id, runDate: date }, { workspaceId: workspace.id, dedupe: true });
  return out;
}

// BUG-040: alert state for a dashboard card or KPI. Thresholds (percent values arrive as '12.5%' strings):
//   site health  < 70 bad, < 85 warn      visibility  < 5 bad, < 20 warn      AI visibility  0 bad, < 25 warn
//   organic traffic / keywords / organic keywords  0 bad      referring domains  < 10 warn
// No value yet ('—', 'not run', null) = 'none': not an alert, just not measured.
export const SEVERITY_RULES = {
  health: { bad: 70, warn: 85 }, 'site audit': { bad: 70, warn: 85 },
  visibility: { bad: 5, warn: 20 },
  ai: { bad: 1, warn: 25 },
  traffic: { bad: 1 }, 'est. organic traffic': { bad: 1 },
  keywords: { bad: 1 }, 'tracked keywords': { bad: 1 }, 'organic keywords': { bad: 1 },
  backlinks: { warn: 10 },
};
export function severityFor(key, value) {
  const rule = SEVERITY_RULES[String(key || '').toLowerCase()];
  if (!rule) return 'none';
  const n = typeof value === 'number' ? value : (/^\s*-?\d+(\.\d+)?\s*%?\s*$/.test(String(value ?? '')) ? parseFloat(value) : null);
  if (n == null || Number.isNaN(n)) return 'none';
  if (rule.bad != null && n < rule.bad) return 'bad';
  if (rule.warn != null && n < rule.warn) return 'warn';
  return 'good';
}
// BUG-040: where each bottom-row KPI is explained.
export function kpiHref(label, project) {
  const p = project ? `project=${project.id}` : '';
  const map = {
    'Tracked keywords': `/seo/position-tracking?${p}`,
    'Organic keywords': `/seo/organic-rankings?domain=${encodeURIComponent(project?.domain || '')}`,
    'Est. organic traffic': `/seo/domain-overview?domain=${encodeURIComponent(project?.domain || '')}`,
    'Organic sessions (GA4)': `/traffic/overview?${p}`,
    Visibility: `/seo/position-tracking?${p}`,
    'Site audit': `/seo/site-audit?${p}`,
    'Data spend (month)': '/billing',
  };
  return map[label] || null;
}

// Live defect 2026-10-12: the home page is read-only like every other page opened without Run, so it reads a
// cached row past its TTL too (marked stale) instead of saying "not fetched" while Domain Overview shows the number.
const STALE_OK = { allowStale: true };
// The backlinks summary lives under two cache keys: Domain Overview's and Backlink Analytics'. Read either.
async function blSummaryFor(domain) {
  const a = await peek(E.blSummary, overviewSummaryTask(domain), STALE_OK);
  if (first(a)) return a;
  return (await peek(E.blSummary, BACKLINKS_SUMMARY_TASK(domain), STALE_OK)) || a;
}

async function cardsFor(project) {
  const loc = labsLocation(project.location_code);
  const [crawl, running, kwc, lastRun, ai, rankOv, blSum] = await Promise.all([
    one('SELECT id, health_score, finished_at FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]),
    one('SELECT id FROM crawls WHERE project_id = ? AND state = "running" LIMIT 1', [project.id]),
    one('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [project.id]),
    q('SELECT position, run_date FROM rank_runs WHERE project_id = ? AND run_date = (SELECT MAX(run_date) FROM rank_runs WHERE project_id = ?)', [project.id, project.id]),
    one('SELECT COUNT(*) AS runs, SUM(mentions_brand) AS brand, SUM(mentions_domain) AS dom, SUM(CASE WHEN mentions_brand = 1 OR mentions_domain = 1 THEN 1 ELSE 0 END) AS hit, COUNT(DISTINCT prompt_id) AS prompts FROM ai_runs WHERE project_id = ? AND error IS NULL AND run_at >= (NOW() - INTERVAL 30 DAY)', [project.id]),
    peek(E.rankOverview, { target: project.domain, location_code: loc, language_code: LANGUAGE }, STALE_OK),
    blSummaryFor(project.domain),
  ]);
  const m = first(rankOv) ? (first(rankOv).items || [])[0]?.metrics || null : null;
  const bl = first(blSum);
  const cachedNote = (r) => (r?.stale ? `cached ${new Date(r.fetchedAt).toISOString().slice(0, 10)}` : 'cached');
  const ranked = lastRun.length;
  const vis = ranked ? Math.round((lastRun.reduce((n, r) => n + CTR(r.position), 0) / ranked) * 1000) / 10 : null;
  const aiRuns = Number(ai?.runs || 0);
  const setupHref = `/seo/dashboard?project=${project.id}&action=setup&run=1`;
  const needsSetup = !crawl && !running && !ranked;
  const kwN = Number(kwc.n);
  const cards = [
    { key: 'ai', label: 'AI visibility', value: aiRuns ? `${Math.round((Number(ai.hit) / aiRuns) * 100)}%` : '—', sub: aiRuns ? `${ai.hit} of ${aiRuns} AI answers named you (30 days)` : 'no AI prompt runs yet', href: '/ai/prompt-tracking', setup: !aiRuns ? { label: 'Add prompts', href: `/ai/prompt-tracking?project=${project.id}` } : null },
    { key: 'mentions', label: 'Mentions', value: aiRuns ? Number(ai.brand || 0) : '—', sub: aiRuns ? `brand named in AI answers · domain cited ${Number(ai.dom || 0)}×` : 'needs AI prompt runs', href: '/ai/prompt-tracking' },
    { key: 'health', label: 'Site health', value: crawl ? `${Number(crawl.health_score)}%` : running ? 'crawling' : '—', sub: crawl ? `crawl #${crawl.id}` : running ? `crawl #${running.id} in progress` : 'no crawl yet', href: `/seo/site-audit?project=${project.id}`, setup: needsSetup || (!crawl && !running) ? { label: 'Set up', href: setupHref, method: 'post' } : null },
    { key: 'visibility', label: 'Visibility', value: vis == null ? '—' : `${vis}%`, sub: ranked ? `${ranked} tracked keywords (unranked count as 0), run of ${String(lastRun[0].run_date).slice(0, 10)}` : 'needs the first rank run', href: `/seo/position-tracking?project=${project.id}`, setup: !ranked && kwN === 0 && crawl ? { label: 'Set up', href: setupHref, method: 'post' } : null },
    { key: 'traffic', label: 'Organic traffic', value: m ? r0(m.organic?.etv) : '—', sub: m ? `monthly visits, Labs estimate (${cachedNote(rankOv)})` : 'not fetched: open Domain Overview and press Run', href: `/seo/domain-overview?domain=${encodeURIComponent(project.domain)}` },
    { key: 'keywords', label: 'Keywords', value: kwN, sub: m ? `${r0(m.organic?.count)} organic in the Labs index` : 'tracked in Position Tracking', href: `/seo/position-tracking?project=${project.id}` },
    { key: 'backlinks', label: 'Backlinks', value: bl ? bl.backlinks : '—', sub: bl ? `${bl.referring_domains} referring domains (${cachedNote(blSum)})` : 'not fetched: open Backlink Analytics and press Run', href: `/seo/backlinks?domain=${encodeURIComponent(project.domain)}` },
  ];
  for (const c of cards) c.severity = severityFor(c.key, c.key === 'backlinks' ? (bl ? bl.referring_domains : null) : c.value);
  return { project: { id: project.id, name: project.name, domain: project.domain }, cards, needsSetup, hasKeywords: kwN > 0, setupHref, price: setupPriceNote(kwN > 0) };
}

// The base dashboard makes its own Labs call; give it a cache-only client so opening the home page never spends.
const cacheOnly = (dfs) => ({ ...dfs, call: async (endpoint, task) => {
  const hit = await peek(endpoint, task, STALE_OK);
  if (hit) return hit;
  throw Object.assign(new Error('not fetched yet (no cached copy; open Domain Overview and press Run)'), { code: 'not_cached' });
} });

registerTool('seo/dashboard', (() => {
  const base = getTool('seo/dashboard')?.handler;
  return async (ctx) => {
    const { input, req, project, projects, workspace, plan, user } = ctx;
    let flash;
    if (project && input.run && req.query.action === 'setup') {
      if (user && user.role !== 'owner') flash = 'Only the workspace owner can start Set up.';
      else {
        const s = await setupProject(project, workspace, plan || planFor(workspace));
        flash = `Set up queued for ${project.domain}: site audit job #${s.jobs.audit}${s.seeded ? `, keyword seed job #${s.jobs.seed}` : ''}, first rank check job #${s.jobs.rank}. They run on the next job ticks.`;
      }
    }
    const vm = await base({ ...ctx, dfs: cacheOnly(ctx.dfs) });
    if (!vm) return vm;
    const strips = [];
    for (const p of projects && projects.length ? projects : project ? [project] : []) strips.push(await cardsFor(p));
    // Simple mode, non-owner: the Set up note keeps "Site audit is free" and loses the dollar figures (src/simple/prices.js).
    if (!showPrices(req?.auth)) for (const st of strips) st.price = { text: plainPrices(st.price.text, req?.auth) };
    const kpis = (vm.kpis || []).map((k) => ({ ...k, href: k.href || kpiHref(k.label, project), severity: severityFor(k.label, k.value) }));
    return { ...vm, kpis, view: 'project-home', flash: flash || vm.flash, extra: { ...(vm.extra || {}), strips, activeProjectId: project?.id ?? null, seoGuide: buildSeoGuide(project) } };
  };
})());
