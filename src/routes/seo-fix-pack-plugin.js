// SEO Parity Fix-Pack routes (two-wave 2026-12-06, guide §3): mounts the pack's
// registerSeoFixPackRoutes (src/routes/seo-fix-pack.js) with RankHub-shaped deps.
// Everything sits behind config.seo.fixPack (SEO_FIX_PACK=1, default off): while the
// flag is off this plugin registers nothing, so the routes 404 and the MCP tools
// stay hidden (SEO_TOOL_FLAG in src/api/mcp-tools.js).
// Deps notes: loadProjectSnapshot reads only stored data ($0, no paid calls);
// saveBundle/getLatestBundle keep the latest bundle in process memory (a restart
// loses it; durable effects of mark-deployed land in seo_timeline_events and a
// seo_work_items follow-up in recordDeployment); indexNowConfig returns null on
// purpose — this surface never pings IndexNow live (the flag-gated IndexNow lanes
// in src/engines/indexnow-events.js and src/tools/seo-indexnow.js own submissions).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { currentUser } from '../auth.js';
import { registerSeoFixPackRoutes } from './seo-fix-pack.js';

const asJson = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };
const safe = async (fn, d) => { try { return await fn(); } catch { return d; } };

const latestBundles = new Map(); // `${workspaceId}:${projectId}` -> bundle

async function loadProjectSnapshot(scope) {
  const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [scope.projectId, scope.workspaceId]);
  if (!project) return { project: { id: scope.projectId, domain: '' } };
  const crawl = await safe(() => one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]), null);
  const currentCrawlIssues = crawl ? await safe(() => q('SELECT rule_id, url AS url_key, severity FROM crawl_issues WHERE crawl_id = ? LIMIT 2000', [crawl.id]), []) : [];
  const priorIssueStates = await safe(() => q('SELECT rule_id, url_key, severity, status, first_seen_crawl_id, last_seen_crawl_id, fixed_crawl_id, regressed_count, muted_reason, task_id, first_seen_at FROM seo_issue_state WHERE workspace_id = ? AND project_id = ? LIMIT 2000', [scope.workspaceId, scope.projectId]), []);
  const rankRuns = await safe(() => q('SELECT keyword, run_date, top10, serp_rows FROM rank_runs WHERE project_id = ? ORDER BY run_date DESC LIMIT 500', [project.id]), []);
  const pendingWorkItems = await safe(() => q('SELECT * FROM seo_work_items WHERE project_id = ? AND status IN ("open", "reopened") LIMIT 500', [project.id]), []);
  const projectContextRow = await safe(() => one('SELECT context_json FROM seo_project_context WHERE workspace_id = ? AND project_id = ?', [scope.workspaceId, scope.projectId]), null);
  const timelineEvents = await safe(() => q('SELECT kind, location_id, summary, event_at FROM seo_timeline_events WHERE workspace_id = ? AND project_id = ? ORDER BY event_at DESC LIMIT 50', [scope.workspaceId, scope.projectId]), []);
  return {
    project: { id: project.id, name: project.name || project.domain, domain: project.domain },
    crawlId: crawl?.id || 1,
    currentCrawlIssues,
    priorIssueStates,
    rankRuns: rankRuns.map((r) => ({ keyword: r.keyword, date: r.run_date ? String(r.run_date).slice(0, 10) : null, serp_rows: asJson(r.serp_rows, null) || asJson(r.top10, []) })),
    pendingWorkItems,
    projectContext: projectContextRow ? { context: asJson(projectContextRow.context_json, {}) } : undefined,
    timelineEvents,
  };
}

async function saveBundle(scope, bundle) {
  latestBundles.set(`${scope.workspaceId}:${scope.projectId}`, bundle);
  return { stored: 'memory' };
}

async function getLatestBundle(scope) {
  return latestBundles.get(`${scope?.workspaceId}:${scope?.projectId}`) || null;
}

async function recordDeployment(scope, { action_id, deployed_urls = [], summary = '', indexNowResult = null }) {
  const recorded = { action_id, recorded_at: new Date().toISOString() };
  await safe(() => q(
    'INSERT INTO seo_timeline_events (workspace_id, project_id, event_at, kind, ref_table, ref_id, summary, metadata) VALUES (?, ?, NOW(3), "publish", "seo_fix_pack_actions", ?, ?, ?)',
    [scope.workspaceId, scope.projectId, String(action_id).slice(0, 128), String(summary || `Fix-pack action ${action_id} marked deployed`).slice(0, 500), JSON.stringify({ deployed_urls, indexNowResult })],
  ), null);
  // M3: schedule the outcome check as a research-loop work item (migration 351 shape).
  await safe(() => q(
    'INSERT INTO seo_work_items (workspace_id, project_id, source, source_key, title, baseline_json, check_on, status) VALUES (?, ?, "manual", ?, ?, ?, DATE_ADD(CURDATE(), INTERVAL 14 DAY), "open") ON DUPLICATE KEY UPDATE check_on = VALUES(check_on), status = "open"',
    [scope.workspaceId, scope.projectId, `fixpack:${action_id}`.slice(0, 190), String(summary || `Verify fix-pack action ${action_id}`).slice(0, 200), JSON.stringify({ action_id, deployed_urls })],
  ), null);
  return recorded;
}

export default async function seoFixPackPlugin(app) {
  if (!config.seo.fixPack) return; // SEO_FIX_PACK off: no routes, as if the pack were not installed
  await app.register(async (instance) => {
    instance.addHook('preHandler', async (req, reply) => {
      const auth = req.auth || await currentUser(req).catch(() => null);
      const user = auth?.user || auth; // currentUser returns { user, workspace, ... }; the row lives at .user
      if (!user) return reply.code(401).send({ error: 'Sign in required' });
      const projectId = Number(req.body?.project_id || req.query?.project || req.body?.project || 0) || null;
      req.scope = { workspaceId: user.workspace_id ?? user.workspaceId ?? auth?.workspace?.id ?? null, projectId, userId: user.id };
    });
    registerSeoFixPackRoutes(instance, {
      loadProjectSnapshot,
      saveBundle,
      getLatestBundle,
      recordDeployment,
      indexNowConfig: async () => null, // never ping IndexNow from this surface (see header)
    });
  });
}
