// Two owner-started follow-ups to a finished Site Audit crawl (lane S1). Both run only after an explicit Run on the
// Site Audit page that quoted the price first; neither is ever queued by the scheduler.
//
//   site_audit_psi  Core Web Vitals for a sample of pages (spec row #5). Google PageSpeed Insights, two calls per page
//                   (mobile, desktop), chunked inside the tick deadline. RankHub charges $0; the key's quota is Google's.
//   site_audit_js   JS-rendered check (spec row #6, setting audit_js_render, default off). DataForSEO on_page/instant_pages
//                   with JavaScript off and on, per sampled page, priced from the repo price table before the Run.
//                   A headless browser on the VPS would be $0 but is not built; see docs/GAP-AUDIT.md.
import { q, one } from '../db.js';
import { registerJob } from '../jobs.js';
import { runPsi } from '../integrations/psi.js';
import { makeClient } from '../data/dataforseo.js';
import { planFor } from '../plans.js';
import { loadCrawl } from '../engines/crawler.js';
import { runJsImpact, JS_ENDPOINT } from '../engines/js-impact.js';
import { healthScore } from '../engines/rules.js';

export const extrasDeps = { psiFetch: undefined, dfsClient: (opts) => makeClient(opts) };
export const PSI_STRATEGIES = ['mobile', 'desktop'];

async function ownCrawl(job, crawlId, projectId) {
  return one('SELECT id, project_id, workspace_id FROM crawls WHERE id = ? AND project_id = ? AND (? IS NULL OR workspace_id = ?)', [crawlId, projectId, job.workspace_id ?? null, job.workspace_id ?? null]);
}

registerJob('site_audit_psi', async (job, ctx) => {
  const { crawlId, projectId, urls = [] } = job.payload;
  if (!(await ownCrawl(job, crawlId, projectId))) return { done: true, result: { skipped: 'crawl gone' } };
  const done = new Set((await q('SELECT url, strategy FROM audit_psi_pages WHERE crawl_id = ?', [crawlId])).map((r) => `${r.strategy}\n${r.url}`));
  let ran = 0;
  for (const url of urls) {
    for (const strategy of PSI_STRATEGIES) {
      if (done.has(`${strategy}\n${url}`)) continue;
      if (ran > 0 && Date.now() > ctx.deadline - 2000) return { done: false, payload: job.payload }; // at least one call per tick, so a slow API still makes progress
      let result = null; let error = null;
      try { result = await runPsi(url, { strategy, fetchImpl: extrasDeps.psiFetch || fetch, timeoutMs: 25000 }); } catch (e) { error = String(e.message || e).slice(0, 240); }
      await q('INSERT INTO audit_psi_pages (crawl_id, url, strategy, result, error) VALUES (?, ?, ?, ?, ?)', [crawlId, url.slice(0, 1024), strategy, result ? JSON.stringify(result) : null, error]);
      ran++;
    }
  }
  return { done: true, result: { crawlId, calls: ran } };
});

registerJob('site_audit_js', async (job) => {
  const { crawlId, projectId, urls = [] } = job.payload;
  const crawl = await ownCrawl(job, crawlId, projectId);
  if (!crawl) return { done: true, result: { skipped: 'crawl gone' } };
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [crawl.workspace_id]);
  const dfs = extrasDeps.dfsClient({ workspaceId: crawl.workspace_id, workspace, plan: planFor(workspace) });
  const run = await runJsImpact(dfs, urls);
  await q('INSERT INTO audit_probes (crawl_id, kind, result, cost_usd) VALUES (?, "js_impact", ?, ?)', [crawlId, JSON.stringify(run), run.cost || 0]);
  const added = await applyJsFindings(crawlId, run.rows);
  return { done: true, result: { crawlId, pages: urls.length, cost: run.cost, ...added, endpoint: JS_ENDPOINT } };
});

// Turns verdicts into issues on the crawl they were measured on, then re-scores that crawl from its stored issue rows.
export async function applyJsFindings(crawlId, rows) {
  await q('DELETE FROM crawl_issues WHERE crawl_id = ? AND rule_id IN ("js_content_hidden", "js_links_hidden")', [crawlId]);
  const fresh = [];
  for (const r of rows) {
    if (r.verdict === 'needs JavaScript' || r.verdict === 'partly JavaScript') fresh.push(['js_content_hidden', 'warning', r.url, `${r.without.words ?? '?'} words without JavaScript, ${r.withJs.words ?? '?'} with`]);
    if ((r.linksDelta ?? 0) >= 5) fresh.push(['js_links_hidden', 'notice', r.url, `${r.without.internalLinks ?? '?'} internal links without JavaScript, ${r.withJs.internalLinks ?? '?'} with`]);
  }
  if (fresh.length) await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url, detail) VALUES ?', [fresh.map((f) => [crawlId, f[0], f[1], f[2].slice(0, 1024), f[3]])]);
  const data = await loadCrawl(crawlId);
  const all = await q('SELECT rule_id AS ruleId, severity, url FROM crawl_issues WHERE crawl_id = ?', [crawlId]);
  const okPages = data.pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error).length;
  const score = healthScore(all, okPages);
  await q('UPDATE crawls SET health_score = ? WHERE id = ? AND project_id = ?', [score, crawlId, data.crawl.project_id]);
  return { jsIssues: fresh.length, score };
}
