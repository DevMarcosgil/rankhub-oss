// site_audit job: chunked crawl. Payload { key: 'audit:<projectId>', projectId, pageLimit, crawlId? }.
// Step 1 seeds the crawl (robots + sitemap + home); every later step fetches up to ~25 pages
// inside the tick deadline; the final step runs the rules, scores, diffs and marks done.
import { q, one } from '../db.js';
import { registerJob } from '../jobs.js';
import { startCrawl, crawlStep, loadCrawl } from '../engines/crawler.js';
import { evaluate, healthScore, countBySeverity, diffIssues } from '../engines/rules.js';
import { safeFetch } from '../util/safe-fetch.js';
import { seedExternal, externalStep, loadExternal } from '../engines/audit-external.js';
import { alertNewIssues } from '../engines/audit-alerts.js';
import { syncIssueStates } from '../seo/research-store.js';
import { submitCrawlDiff } from '../engines/indexnow-events.js';
import { reconcileIssueState } from '../engines/seo-parity/issue-ledger.js';

// Tests inject their fixture transport; production always uses validated public fetches.
export const siteAuditDeps = { fetchImpl: undefined };

const asJson = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };

export async function finishCrawl(crawlId) {
  const data = await loadCrawl(crawlId);
  if (!data) throw new Error(`crawl ${crawlId} not found`);
  const { crawl, summary, pages, links } = data;
  // Migration 249: the sitemap list, robots-blocked sitemap URLs and the outside-link / image probes feed the extra rules.
  const sitemapBlocked = (await q('SELECT url FROM crawl_blocked WHERE crawl_id = ? AND via = "sitemap" LIMIT 500', [crawlId]).catch(() => [])).map((r) => r.url);
  const external = await loadExternal(crawlId).catch(() => []);
  const evalSummary = { ...summary, sitemapList: asJson(crawl.sitemap_urls, []), sitemapBlocked, crawlCapped: pages.length >= Number(crawl.page_limit || 0), unreadUrls: Number((await one('SELECT COUNT(*) AS n FROM crawl_queue WHERE crawl_id = ? AND state IN ("queued", "skipped")', [crawlId]))?.n || 0) };
  const issues = evaluate({ pages, links, summary: evalSummary, external });
  const okPages = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error).length;
  const score = healthScore(issues, okPages);
  await q('DELETE FROM crawl_issues WHERE crawl_id = ?', [crawlId]);
  if (issues.length) {
    const rows = issues.map((i) => [crawlId, i.ruleId, i.severity, i.url.slice(0, 1024), i.detail ? String(i.detail).slice(0, 512) : null]);
    for (let i = 0; i < rows.length; i += 500) await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url, detail) VALUES ?', [rows.slice(i, i + 500)]);
  }
  // Diff against the previous finished crawl of the same project.
  const prev = await one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" AND id < ? ORDER BY id DESC LIMIT 1', [crawl.project_id, crawlId]);
  let diff = { added: [], fixed: [] };
  if (prev) {
    const prevIssues = (await q('SELECT rule_id AS ruleId, severity, url, detail FROM crawl_issues WHERE crawl_id = ?', [prev.id]));
    diff = diffIssues(prevIssues, issues);
  }
  const counts = countBySeverity(issues);
  const ttfbs = pages.filter((p) => p.ttfbMs != null).map((p) => p.ttfbMs);
  const newSummary = {
    ...summary,
    counts,
    okPages,
    avgTtfbMs: ttfbs.length ? Math.round(ttfbs.reduce((a, b) => a + b, 0) / ttfbs.length) : null,
    previousCrawlId: prev?.id ?? null,
    externalChecked: external.length,
    diff: { added: diff.added.length, fixed: diff.fixed.length, addedSample: diff.added.slice(0, 200), fixedSample: diff.fixed.slice(0, 200) },
  };
  await q('UPDATE crawls SET state = "done", finished_at = NOW(), health_score = ?, summary = ? WHERE id = ?', [score, JSON.stringify(newSummary), crawlId]);
  // "New errors since the last crawl": in-app alert to owners and admins; email only if the project opted in.
  let alert = null;
  try {
    const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id <=> ?', [crawl.project_id, crawl.workspace_id]);
    const prevScore = prev ? (await one('SELECT health_score FROM crawls WHERE id = ? AND project_id = ?', [prev.id, crawl.project_id]))?.health_score : null;
    if (project) alert = await alertNewIssues({ project, crawlId, previous: prev, added: diff.added, score, previousScore: prevScore == null ? null : Number(prevScore) });
  } catch (e) { alert = { error: String(e.message || e).slice(0, 200) }; } // an alert failure never fails the crawl
  let issueState = null;
  try {
    const project = await one('SELECT * FROM projects WHERE id = ?', [crawl.project_id]);
    if (project) issueState = await syncIssueStates({ project, crawlId, issues });
  } catch (e) { issueState = { error: String(e.message || e).slice(0, 200) }; }
  // M2 (SEO Parity Pack, migration 588): reconcile this crawl into the persistent seo_issue_state
  // ledger alongside the research-loop states above. Failure-isolated like its neighbours: a ledger
  // failure never fails the crawl. Task create/close/reopen queues are computed by the reconciler and
  // surfaced in the crawl result; applying them to seo_work_items happens in the Fix-Pack runner.
  let packLedger = null;
  try {
    const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [crawl.project_id, crawl.workspace_id]);
    if (project) {
      const prior = await q('SELECT rule_id, url_key, severity, status, first_seen_crawl_id, last_seen_crawl_id, fixed_crawl_id, regressed_count, muted_reason, task_id, first_seen_at FROM seo_issue_state WHERE workspace_id = ? AND project_id = ?', [project.workspace_id, project.id]).catch(() => []);
      const recon = reconcileIssueState(prior, issues.map((i) => ({ rule_id: i.ruleId, url_key: i.url, severity: i.severity })), { crawlId });
      for (const s of recon.nextStates) {
        await q('INSERT INTO seo_issue_state (workspace_id, project_id, rule_id, url_key, severity, status, first_seen_crawl_id, last_seen_crawl_id, fixed_crawl_id, regressed_count, muted_reason, task_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE severity = VALUES(severity), status = VALUES(status), last_seen_crawl_id = VALUES(last_seen_crawl_id), fixed_crawl_id = VALUES(fixed_crawl_id), regressed_count = VALUES(regressed_count), muted_reason = VALUES(muted_reason), task_id = VALUES(task_id)',
          [project.workspace_id, project.id, s.rule_id, String(s.url_key).slice(0, 512), s.severity, s.status, s.first_seen_crawl_id, s.last_seen_crawl_id, s.fixed_crawl_id ?? null, s.regressed_count ?? 0, s.muted_reason ?? null, s.task_id ?? null]);
      }
      packLedger = { states: recon.nextStates.length, tasksToCreate: recon.tasksToCreate.length, tasksToClose: recon.tasksToClose.length, tasksToReopen: recon.tasksToReopen.length };
    }
  } catch (e) { packLedger = { error: String(e.message || e).slice(0, 200) }; }
  // IndexNow on scan: pages new since the previous crawl go to Bing/Yandex/Yep (flag-gated inside
  // the helper; a submission failure never fails the crawl, same rule as the alert above).
  let indexNow = null;
  try {
    const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [crawl.project_id, crawl.workspace_id]);
    if (project) indexNow = await submitCrawlDiff({ workspaceId: crawl.workspace_id, projectId: crawl.project_id, domain: project.domain, crawlId, previousCrawlId: prev?.id ?? null });
  } catch (e) { indexNow = { error: String(e.message || e).slice(0, 200) }; }
  return { score, issues: issues.length, counts, pages: pages.length, diff: newSummary.diff, alert, issueState, packLedger, indexNow };
}

registerJob('site_audit', async (job, ctx) => {
  const { projectId, pageLimit = 100 } = job.payload;
  const project = await one('SELECT * FROM projects WHERE id = ? AND (? IS NULL OR workspace_id = ?)', [projectId, job.workspace_id ?? null, job.workspace_id ?? null]);
  if (!project) return { done: true, result: { skipped: 'project gone' } };
  const fetchImpl = siteAuditDeps.fetchImpl || safeFetch;
  let { crawlId } = job.payload;
  if (!crawlId) {
    crawlId = await startCrawl({ projectId, workspaceId: job.workspace_id, domain: project.domain, pageLimit, startUrl: job.payload.startUrl || null, fetchImpl });
    if (job.payload.trigger === 'scheduled') await q('UPDATE crawls SET trigger_kind = "scheduled" WHERE id = ? AND project_id = ?', [crawlId, projectId]);
    return { done: false, payload: { ...job.payload, crawlId } };
  }
  const crawl = await one('SELECT state FROM crawls WHERE id = ? AND project_id = ?', [crawlId, projectId]);
  if (!crawl) return { done: true, result: { skipped: 'crawl row gone' } };
  if (crawl.state === 'done') return { done: true, result: { crawlId, alreadyDone: true } };
  try {
    let payload = { ...job.payload, crawlId };
    if (payload.phase !== 'external') {
      const step = await crawlStep(crawlId, { deadline: ctx.deadline, fetchImpl, log: ctx.log });
      if (!step.done) return { done: false, payload };
      const loaded = await loadCrawl(crawlId);
      await seedExternal(crawlId, loaded.links, loaded.pages);
      payload = { ...payload, phase: 'external' };
    }
    const ext = await externalStep(crawlId, { deadline: ctx.deadline, fetchImpl });
    if (!ext.done) return { done: false, payload };
    const result = await finishCrawl(crawlId);
    return { done: true, result: { crawlId, ...result } };
  } catch (e) {
    if (job.attempts >= 4) await q('UPDATE crawls SET state = "failed", finished_at = NOW(), summary = JSON_SET(COALESCE(summary, "{}"), "$.error", ?) WHERE id = ? AND project_id = ?', [String(e.message).slice(0, 500), crawlId, projectId]);
    throw e;
  }
});
