// One read of the latest finished Site Audit for a project, shaped for the PDF and the public share page.
// Everything is read from stored crawl rows; nothing is fetched and nothing is paid for. Tenant-scoped by workspace and project.
import { q, one } from '../db.js';
import { ruleById, themeOf, THEMES, countBySeverity } from './rules.js';
import { themeScores, scoreTone } from './audit-reports.js';
import { issueSentence } from './audit-copy.js';

const parse = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };
const SEV_ORDER = { error: 0, warning: 1, notice: 2 };

export async function auditReport(workspaceId, projectId, { urlsPerRule = 5 } = {}) {
  const project = await one('SELECT id, name, domain FROM projects WHERE id = ? AND workspace_id = ?', [projectId, workspaceId]);
  if (!project) return null;
  const crawl = await one('SELECT * FROM crawls WHERE workspace_id = ? AND project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [workspaceId, projectId]);
  if (!crawl) return { project, crawl: null };
  const issues = await q('SELECT rule_id, severity, url, detail FROM crawl_issues WHERE crawl_id = ? ORDER BY FIELD(severity, "error", "warning", "notice"), rule_id, url', [crawl.id]);
  const summary = parse(crawl.summary, {});
  const okPages = Number(summary.okPages ?? crawl.pages_crawled ?? 0);
  const byRule = new Map();
  for (const i of issues) {
    const g = byRule.get(i.rule_id) || { ruleId: i.rule_id, severity: i.severity, count: 0, urls: [] };
    g.count++;
    if (g.urls.length < urlsPerRule) g.urls.push({ url: i.url, detail: i.detail });
    byRule.set(i.rule_id, g);
  }
  const groups = [...byRule.values()].map((g) => {
    const r = ruleById(g.ruleId);
    return { ...g, title: r?.title || g.ruleId, why: r?.why || '', fix: r?.fix || '', theme: THEMES.find((t) => t.key === themeOf(g.ruleId))?.label || '', sentence: issueSentence(g.ruleId, g.count) };
  }).sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || b.count - a.count);
  const themes = themeScores({ issues: issues.map((i) => ({ ruleId: i.rule_id, url: i.url })), okPages }).map((t) => ({ ...t, tone: scoreTone(t.score) }));
  const history = (await q('SELECT id, finished_at, health_score FROM crawls WHERE workspace_id = ? AND project_id = ? AND state = "done" AND health_score IS NOT NULL ORDER BY id DESC LIMIT 8', [workspaceId, projectId])).reverse().map((h) => ({ id: Number(h.id), at: h.finished_at, score: Number(h.health_score) }));
  return {
    project,
    crawl: { id: Number(crawl.id), score: crawl.health_score == null ? null : Number(crawl.health_score), finishedAt: crawl.finished_at, pages: Number(crawl.pages_crawled), okPages, pageLimit: Number(crawl.page_limit), trigger: crawl.trigger_kind || 'manual' },
    counts: summary.counts || countBySeverity(issues.map((i) => ({ severity: i.severity }))),
    diff: { added: summary.diff?.added ?? null, fixed: summary.diff?.fixed ?? null, previousCrawlId: summary.previousCrawlId ?? null },
    themes, groups, history, totalIssues: issues.length,
    verdict: crawl.health_score == null ? 'No score' : crawl.health_score >= 90 ? 'Good' : crawl.health_score >= 70 ? 'Needs work' : 'Poor',
  };
}
