// REST API v1 (2026-10-02). Everything the app does, as JSON, for scripts and agents.
//   auth      Authorization: Bearer rh_... (Settings > API keys) or a signed-in session; 401 JSON otherwise
//   scope     the key's user and that user's workspace; every id is checked against it
//   limits    per-key requests per minute (api_keys.rate_per_min), 429 + Retry-After
//   tools     generated from ia.js + the handler registry: GET /api/v1/tools, POST /api/v1/tools/:toolkit/:tool
//   actions   the app's POST form handlers, re-entered as the user: GET /api/v1/actions, POST /api/v1/actions/<path>
//   gates     no paid call without "run": true; publish/send needs "confirm": true; plan caps as in the app
// The OpenAPI document (/api/v1/openapi.json) and the docs page (/api/v1/docs) are public.
import { config, connectorStatus } from '../config.js';
import { q, one } from '../db.js';
import { PLANS, planFor, monthSpend, monthStartUtc } from '../plans.js';
import { listStaleSpend, releaseStaleSpend } from '../budgets.js';
import { TOOLKITS, findToolkit } from '../ia.js';
import { appsFor } from '../entitlements.js';
import { jobTypes } from '../jobs.js';
import { loadPlaybook } from '../tools/playbook.js';
import { listTasks, addTask, setTaskStatus, weekStart, TASK_STATUSES } from '../tools/opportunities.js';
import { renderReport, latestSnapshot, moneyLocked } from '../tools/reports.js';
import { internalHeaders } from '../auth.js';
import { allowsRegistryTool, httpToolList } from './mcp-catalog.js';
import { learnApiRoutes } from './learn.js';
import { scorecardRoutes } from './scorecard.js';
import { flowsV1Routes } from './flows-v1.js';
import { businessLaunchRoutes } from './business-launch.js';
import { rateCheck, ownedWorkspaces, confinedProjects } from './keys.js';
import { projectContext } from './project-context.js';
import { toolDefinition, toolList, customToolList, runTool, projectsOf } from './tools.js';
import { actionList, runAction } from './actions.js';
import { openapi } from './openapi.js';
import { developerChangelog } from './changelog.js';
import { widgetIdeas } from '../ros/widget-ideas.js';
import { workspaceActivity } from '../harness/activity.js'; // Harness packaging (HARNESS_PACKAGING): the transparency meter
import { challenges } from '../learn/challenges/catalog.js';
import { comingSoon } from '../learn/coming-soon.js';
import { catalogRoutes } from './catalog.js';
import { ghlRoutes, GHL_ROUTES } from './ghl.js';
import { lookerRoutes } from './looker.js'; // SEO lane S4: Looker Studio connector endpoints
// ---- realty-flexmls ----
import { realtyRoutes } from './realty.js';
import { affiliateRoutes } from './affiliate-api.js'; // GHL parity W8.6 D-A5-082: /api/v1/affiliates/* (flag CRM_AFFILIATE_API)
import { eventRoutes } from './event-api.js'; // GHL parity W8.6 D-A5-103: /api/v1/events/* (flag CRM_EVENTS)
import { realtyPresence } from '../realty/presence.js';
// ---- end realty-flexmls ----
// ---- bluebeam-phase-f ----
import { fieldMeasureRoutes } from './field-measures.js';
import { phoneW92Routes } from './phone-w92.js'; // W9.2 phone: /api/v1/phone/* (countries, number update, report, pool log)
import { phoneCallTrackingRoutes } from './phone-calltracking.js'; // Call tracking: /api/v1/phone/lead-sources + number channel + call-job link (flag CALL_TRACKING)
import { siteLiveEditRoutes } from './site-live-edit.js'; // SITE_LIVE_EDIT: /api/v1/sites/live-edit/* (draft theme/CSS/features, versioned; publish confirm-gated)
import { adsW93Routes } from './ads-w93.js'; // Batch T D-A5-039: /api/v1/ads/* (Ad Manager API, flag CRM_ADS_API)
import { socialPlannerApiRoutes } from './social-planner-api.js'; // Batch S GHL-289: /api/v1/social/posts (planner API)
import { phoneW91Routes } from './phone-w91.js'; // W9.1 phone: /api/v1/phone/messaging and /api/v1/phone/call-hours
import { fieldPlanAccessRoutes } from './field-plan-access.js';
import { mediaApiRoutes } from './media-api.js'; // GHL-238 (CRM_MEDIA_LIBRARY)
// ---- end bluebeam-phase-f ----
import { parityW104Routes } from './parity-w104.js'; // W10.4: countdown timers, email reads, inbound record, webhook log (each behind its own flag)
import { calendarApiRoutes } from './calendar-api.js'; // lane B GHL-072: calendars, availability schedules, open times (CRM_CALENDAR_SCHEDULE_API)
// ---- r13-seo ----
import { LOCATIONS, TOWN_LOCATIONS } from '../data/locations.js';
import { searchLocations } from '../data/location-list.js';
import { purgeProject } from '../project-purge.js';
import { listRankAlerts, ruleFor, saveRule, cleanRule } from '../engines/rank-alerts.js';
export const COMPETITORS_MAX = 25;
// ---- end r13-seo ----

export const API_VERSION = '1.0.0';

// Named job starters: each one presses an existing button, so the same ownership checks and gates run.
export const JOB_STARTERS = {
  site_audit: { tool: 'seo/site-audit', action: 'start', class: 'write', what: 'Crawl the project site with our own crawler (free).' },
  rank_check: { tool: 'seo/position-tracking', action: 'check', class: 'spend', what: 'Check today\'s positions for the tracked keywords (DataForSEO SERP, priced per keyword).' },
  project_setup: { tool: 'seo/dashboard', action: 'setup', class: 'spend', what: 'Site audit + keyword seed + first rank check (owner only).' },
  ai_run: { path: '/x/ai/run', class: 'spend', what: 'Run the tracked AI prompts (paid LLM calls).' },
  competitor_sitemaps: { path: '/x/traffic/sitemaps', class: 'write', what: 'Fetch watched competitors\' sitemaps (free).' },
};

export function sendError(reply, status, error, message, extra = {}) {
  return reply.code(status).send({ error, message, ...extra });
}

export const apiSpecification=routeTable=>openapi({ tools: toolList(), actions: actionList(routeTable), jobs: JOB_STARTERS, version: API_VERSION, server: config.appUrl, ghl: GHL_ROUTES.map(([method, path, , cls]) => ({ method, path, cls })) });

export default async function apiV1Routes(app) {
  const PUBLIC = new Set(['/api/v1/openapi.json', '/api/v1/docs', '/api/v1/changelog']);

  // Auth + rate limit for every /api/v1 route except the public spec and docs page.
  app.addHook('preHandler', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (!path.startsWith('/api/v1') || PUBLIC.has(path)) return;
    if (!req.auth) return sendError(reply, 401, 'unauthorized', 'Send Authorization: Bearer rh_<key> (Settings > API keys).');
    if (req.auth.apiKey && !req.auth.internal) {
      const r = rateCheck(req.auth.apiKey);
      reply.header('X-RateLimit-Limit', r.limit).header('X-RateLimit-Remaining', r.remaining).header('X-RateLimit-Reset', r.resetSec);
      if (!r.ok) return reply.code(429).header('Retry-After', r.resetSec).send({ error: 'rate_limited', message: `Rate limit ${r.limit}/min for this key. Retry in ${r.resetSec}s.` });
    }
  });

  const ws = (req) => req.auth.workspace;
  // Phase 6.2: a project-confined API key (project: entries, HARNESS_KEYS on)
  // gets null for any project outside its allowlist — the same not_found the
  // route already returns for a foreign project, so every /projects/:id*
  // route below confines without per-route code. (Distinct from migration
  // 926's `hidden`: hiding is list display; confinement is access.)
  const ownProject = async (req, id) => {
    const confined = confinedProjects(req.auth);
    if (confined && !confined.includes(Number(id))) return null;
    return one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [Number(id), ws(req).id]);
  };
  const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

  if (config.rosFullSuite.enabled) {
    businessLaunchRoutes(app);
    learnApiRoutes(app);
  }

  // Harness coverage (2026-12-19): the owner scorecard read and the Flows list/read/draft
  // surface — features that existed only as session pages/APIs get /api/v1 + MCP exposure.
  scorecardRoutes(app, { ownProject, sendError });
  if (config.flows?.enabled) flowsV1Routes(app, { ownProject, sendError });

  // ---------- public: spec + docs ----------
  app.get('/api/v1/openapi.json', async () => apiSpecification(app.routeTable));
  app.get('/api/v1/docs', async (req, reply) => reply.view('public/api-docs.ejs', { title: 'API', businessSuite:config.rosFullSuite.enabled, tools: toolList(), actions: actionList(app.routeTable), jobs: JOB_STARTERS, toolkitsList: TOOLKITS, version: API_VERSION }, { layout: 'layout-public.ejs' }));
  // Public developer changelog (2026-11-29): the repo changelogs, parsed and capped (src/api/changelog.js).
  app.get('/api/v1/changelog', async () => ({ api: 'RankHub', version: API_VERSION, ...developerChangelog() }));

  // ---------- who am I ----------
  app.get('/api/v1', async (req) => ({
    api: 'RankHub', version: API_VERSION, docs: '/api/v1/docs', openapi: '/api/v1/openapi.json', changelog: '/api/v1/changelog', mcp: '/mcp',
    endpoints: ['/api/v1/me', '/api/v1/workspaces', '/api/v1/projects', '/api/v1/tools', '/api/v1/catalog', '/api/v1/ghl', '/api/v1/actions', '/api/v1/jobs', '/api/v1/reports', '/api/v1/connectors', '/api/v1/usage', '/api/v1/playbook', '/api/v1/tasks', '/api/v1/looker/datasets',
      '/api/v1/realty','/api/v1/mcp-tools', ...(config.rosFullSuite.enabled?['/api/v1/home-catalog']:[]), ...(config.rosFullSuite.enabled ? ['launch','market-report','strategy-brief','business-operations','widgets','challenges','play-learn',
        'market-campaign','market-campaign/preview','market-campaign/pilot'].map(path=>'/api/v1/projects/{id}/'+path) : [])],
  }));
  if(config.rosFullSuite.enabled)app.get('/api/v1/home-catalog', async (req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    return {
      screens:['Apps','Widgets','Games'],
      widgets:widgetIdeas.map(({id,group,title,detail})=>({id,group,title,detail})),
      challenges,comingSoon,
      guide:'These are shortcut ideas and upcoming games. The signed-in launcher filters tools by access. Pins stay on the device. Use business_challenges for short games and play_learn for courses.'
    };
  });
  app.get('/api/v1/mcp-tools', async (req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    return {tools:httpToolList(req.auth)};
  });
  app.get('/api/v1/me', async (req) => {
    const { user, workspace, apiKey } = req.auth;
    const out = { user: { id: user.id, email: user.email, name: user.name, role: user.role }, workspace: { id: workspace.id, name: workspace.name, plan: workspace.plan }, key: apiKey ? { id: apiKey.id, name: apiKey.name, prefix: apiKey.prefix, rate_per_min: apiKey.rate_per_min, master: !!apiKey.is_master } : null, via: apiKey ? 'api_key' : 'session' };
    // A master key names every workspace it can act in, so a client can pick one
    // (x-rankhub-workspace header or ?workspace=) without guessing.
    if (apiKey?.is_master) out.key.workspaces = (await ownedWorkspaces(user)).map((w) => ({ id: w.id, name: w.name, slug: w.slug, plan: w.plan }));
    return out;
  });

  // ---------- admin: spend reconciliation (owner only) ----------
  // Open spend holds block identical provider requests until an operator releases
  // them. Dry run (no confirm) lists what would be released; confirm:true releases.
  app.post('/api/v1/admin/spend-reconcile', async (req, reply) => {
    const { user, workspace } = req.auth;
    if (!user || user.role !== 'owner' || req.auth.acting) return sendError(reply, 403, 'owner_required', 'Only the workspace owner can reconcile spend holds.');
    const body = req.body || {};
    const provider = body.provider ? String(body.provider).slice(0, 32) : null;
    if (body.confirm !== true) {
      const stale = await listStaleSpend({ workspaceId: workspace.id, provider });
      return { ok: true, dry_run: true, count: stale.length, reservations: stale };
    }
    const reason = String(body.reason || '');
    if (reason.length < 8) return sendError(reply, 400, 'reason_required', 'A reconciliation reason/reference of at least 8 characters is required.');
    const result = await releaseStaleSpend({ workspaceId: workspace.id, provider, reason });
    return { ok: true, dry_run: false, ...result };
  });

  // ---------- workspaces + projects ----------
  app.get('/api/v1/workspaces', async (req) => {
    const w = ws(req);
    const plan = planFor(w);
    // A master key lists every workspace its owner owns (the acting one included); any other
    // caller sees only the workspace it acts in. Another tenant's workspace is never listed.
    if (req.auth.apiKey?.is_master) {
      const owned = await ownedWorkspaces(req.auth.user);
      return { workspaces: owned.map((o) => { const p = planFor(o); return { id: o.id, name: o.name, slug: o.slug, plan: o.plan, plan_label: p.label, caps: capsOf(p), acting: o.id === w.id }; }) };
    }
    return { workspaces: [{ id: w.id, name: w.name, slug: w.slug, plan: w.plan, plan_label: plan.label, caps: capsOf(plan) }] };
  });
  app.get('/api/v1/projects', async (req) => {
    // Migration 926: hidden projects leave the business list by default; ?include_hidden=1 lists
    // every project (each row carries its hidden flag either way). A project read by id below is
    // never filtered — hiding is a list-display concern, not an access block.
    const includeHidden = ['1', 'true'].includes(String(req.query?.include_hidden || '').toLowerCase());
    const rows = await q(`SELECT p.id, p.name, p.domain, p.location_code, p.location_name, p.created_at, p.hidden, (SELECT COUNT(*) FROM keywords k WHERE k.project_id = p.id) AS keywords FROM projects p WHERE p.workspace_id = ?${includeHidden ? '' : ' AND p.hidden = 0'} ORDER BY p.id`, [ws(req).id]);
    // Phase 6.2: a confined key lists only its own projects.
    const confined = confinedProjects(req.auth);
    const visible = confined ? rows.filter((r) => confined.includes(Number(r.id))) : rows;
    return { count: visible.length, projects: visible.map((r) => ({ ...r, keywords: Number(r.keywords), hidden: Number(r.hidden) === 1 })) };
  });
  app.post('/api/v1/projects', async (req, reply) => {
    const b = body(req);
    if (!b.domain) return sendError(reply, 400, 'bad_request', 'Send { "domain": "example.com", "name"?, "location_code"? }.');
    const before = new Set((await projectsOf(ws(req).id)).map((p) => p.id));
    const r = await runAction(app, req.auth, '/projects/new', { domain: b.domain, name: b.name, location_code: b.location_code });
    const created = (await projectsOf(ws(req).id)).find((p) => !before.has(p.id));
    if (!created) return sendError(reply, 400, 'not_created', 'Project not created: the plan cap is reached or the domain is empty.', { plan: ws(req).plan, status: r.status });
    return reply.code(201).send({ project: created });
  });
  app.get('/api/v1/projects/:id', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    const kw = await one('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [p.id]);
    return { project: { id: p.id, name: p.name, domain: p.domain, location_code: p.location_code, location_name: p.location_name, created_at: p.created_at, keywords: Number(kw.n), hidden: Number(p.hidden) === 1 } };
  });
  app.get('/api/v1/projects/:id/keywords', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    const rows = await q('SELECT * FROM keywords WHERE project_id = ? ORDER BY id', [p.id]);
    return { project: p.id, count: rows.length, keywords: rows };
  });
  app.post('/api/v1/projects/:id/keywords', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    const b = body(req);
    const list = [].concat(b.keywords || []).map(String);
    if (!list.length) return sendError(reply, 400, 'bad_request', 'Send { "keywords": ["kw1", "kw2"], "location_code"?, "device"?, "tags"? }.');
    const r = await runAction(app, req.auth, `/projects/${p.id}/keywords`, { keywords: list.join('\n'), location_code: b.location_code, device: b.device, tags: b.tags });
    return { project: p.id, added: Number(r.body.flash?.added ?? 0), note: 'Plan keyword caps apply; duplicates are skipped.' };
  });

  // ---- r13-seo ---- API backlog #5: project update / delete, keyword delete, competitor list / add / delete.
  // Writes need an owner or admin (and a key with the write scope: security.permissionFor classifies every non-GET
  // /api/v1 call as write). Another workspace's project is a 404, never a 403, so ids do not leak.
  const manager = (req, reply) => (['owner', 'admin'].includes(req.auth.user?.role) ? null : sendError(reply, 403, 'forbidden', 'A workspace owner or admin is needed to change projects, keywords or competitors.'));
  const settingsOf = (p) => { try { return typeof p.settings === 'string' ? JSON.parse(p.settings || '{}') || {} : p.settings || {}; } catch { return {}; } };
  const projectOut = async (p) => {
    const kw = await one('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [p.id]);
    const s = settingsOf(p);
    return { id: p.id, name: p.name, domain: p.domain, location_code: p.location_code, location_name: p.location_name, created_at: p.created_at, keywords: Number(kw.n), hidden: Number(p.hidden) === 1, service_areas: s.service_areas || null };
  };
  app.put('/api/v1/projects/:id', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    if (manager(req, reply)) return reply;
    const b = body(req);
    const sets = []; const params = [];
    if (b.name !== undefined) {
      const name = String(b.name || '').trim().slice(0, 191);
      if (!name) return sendError(reply, 400, 'bad_request', 'name cannot be empty.');
      sets.push('name = ?'); params.push(name);
    }
    if (b.location_code !== undefined) {
      const loc = LOCATIONS.find((l) => l.code === Number(b.location_code));
      if (!loc) return sendError(reply, 400, 'bad_request', `location_code must be one of: ${LOCATIONS.map((l) => `${l.code} (${l.short})`).join(', ')}.`);
      sets.push('location_code = ?', 'location_name = ?'); params.push(loc.code, loc.name);
    }
    if (b.service_areas !== undefined) {
      const sa = b.service_areas && typeof b.service_areas === 'object' ? b.service_areas : {};
      const cities = [].concat(sa.cities || []).map((c) => String(c).trim()).filter((c) => /^[A-Za-z][A-Za-z .,'-]{1,60}$/.test(c)).slice(0, 30);
      const zips = [].concat(sa.zips || []).map((z) => String(z).trim()).filter((z) => /^\d{5}$/.test(z)).slice(0, 50);
      const s = settingsOf(p);
      s.service_areas = { ...(s.service_areas || {}), cities, zips };
      sets.push('settings = ?'); params.push(JSON.stringify(s));
    }
    if (b.hidden !== undefined) {
      if (![true, false, 1, 0].includes(b.hidden)) return sendError(reply, 400, 'bad_request', 'hidden must be a boolean.');
      sets.push('hidden = ?'); params.push(b.hidden ? 1 : 0);
    }
    if (b.domain !== undefined) return sendError(reply, 400, 'bad_request', 'The domain cannot change (keyword history is tied to it). Create a new project instead.');
    if (!sets.length) return sendError(reply, 400, 'bad_request', 'Send any of { "name", "location_code", "service_areas": { "cities": [], "zips": [] }, "hidden" }.');
    await q(`UPDATE projects SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`, [...params, p.id, ws(req).id]);
    return { project: await projectOut(await ownProject(req, p.id)) };
  });
  app.delete('/api/v1/projects/:id', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    if (manager(req, reply)) return reply;
    // The hard delete is the app's owner-only purge (BUG-057): a browser session of the owner and the project name
    // typed back. An API key is refused there by design, whatever its scopes.
    const r = await purgeProject({ auth: req.auth, projectId: p.id, confirmName: body(req).confirm_name });
    if (!r.ok) return sendError(reply, r.status || 400, r.status === 403 ? 'forbidden' : r.status === 409 ? 'blocked' : 'not_deleted', r.error);
    return { deleted: p.id, rows: r.deleted };
  });
  app.delete('/api/v1/projects/:id/keywords/:kid', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    if (manager(req, reply)) return reply;
    const r = await q('DELETE FROM keywords WHERE id = ? AND project_id = ?', [Number(req.params.kid), p.id]);
    if (!r.affectedRows) return sendError(reply, 404, 'not_found', 'No such keyword in this project.');
    return { project: p.id, deleted: Number(req.params.kid), note: 'Stored rank checks of the keyword are kept as history.' };
  });
  const cleanDomain = (d) => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
  const isDomain = (d) => /^(?=.{3,191}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(d);
  const competitorsOf = async (p) => (await q('SELECT id, domain, added_at FROM competitor_watch WHERE project_id = ? ORDER BY id', [p.id])).map((r) => ({ id: r.id, domain: r.domain, added_at: r.added_at }));
  app.get('/api/v1/projects/:id/competitors', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    const list = await competitorsOf(p);
    return { project: p.id, count: list.length, competitors: list };
  });
  // config.seo.projectContext (default off): read-only project context for agents. Not registered when off.
  if (config.seo?.projectContext) {
    app.get('/api/v1/projects/:id/context', async (req, reply) => {
      const p = await ownProject(req, req.params.id);
      if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
      return projectContext(ws(req).id, p);
    });
  }
  app.post('/api/v1/projects/:id/competitors', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    if (manager(req, reply)) return reply;
    const b = body(req);
    const asked = [...new Set([].concat(b.domains || [], b.domain || []).map(cleanDomain).filter(Boolean))];
    const bad = asked.filter((d) => !isDomain(d) || d === cleanDomain(p.domain));
    const good = asked.filter((d) => !bad.includes(d));
    if (!good.length) return sendError(reply, 400, 'bad_request', `Send { "domain": "rival.com" } or { "domains": [...] } (not this project's own domain).${bad.length ? ` Refused: ${bad.slice(0, 5).join(', ')}.` : ''}`);
    const have = Number((await one('SELECT COUNT(*) AS n FROM competitor_watch WHERE project_id = ?', [p.id])).n);
    let added = 0; let room = Math.max(0, COMPETITORS_MAX - have);
    for (const d of good) { if (!room) break; const r = await q('INSERT IGNORE INTO competitor_watch (project_id, domain) VALUES (?, ?)', [p.id, d]); if (r.affectedRows) { added++; room--; } }
    const list = await competitorsOf(p);
    return reply.code(added ? 201 : 200).send({ project: p.id, added, refused: bad, cap: COMPETITORS_MAX, competitors: list });
  });
  app.delete('/api/v1/projects/:id/competitors/:cid', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    if (manager(req, reply)) return reply;
    const key = String(req.params.cid);
    const r = /^\d+$/.test(key) ? await q('DELETE FROM competitor_watch WHERE id = ? AND project_id = ?', [Number(key), p.id]) : await q('DELETE FROM competitor_watch WHERE domain = ? AND project_id = ?', [cleanDomain(key), p.id]);
    if (!r.affectedRows) return sendError(reply, 404, 'not_found', 'No such competitor on this project.');
    return { project: p.id, deleted: key, competitors: await competitorsOf(p) };
  });
  // Position-tracking notifications (rank_alerts) as JSON: stored rows, $0.
  app.get('/api/v1/projects/:id/rank-alerts', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    const rows = await listRankAlerts(ws(req).id, p.id, { days: req.query.days });
    return { project: p.id, rule: await ruleFor(p.id), count: rows.length, alerts: rows };
  });
  // Semrush tracking/notifications PUT and DELETE: the project's alert rule (in-app rows; nothing is emailed from here).
  // PUT sets enabled / drop_threshold / gain_threshold (1-50 places); DELETE turns alerts off. Owner or admin.
  app.put('/api/v1/projects/:id/rank-alerts', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    if (manager(req, reply)) return reply;
    const b = body(req);
    if (!['enabled', 'drop_threshold', 'gain_threshold'].some((k) => b[k] !== undefined)) return sendError(reply, 400, 'bad_request', 'Send any of { "enabled": true|false, "drop_threshold": 1-50, "gain_threshold": 1-50 }.');
    const cur = await ruleFor(p.id);
    const rule = cleanRule({ enabled: b.enabled === undefined ? cur.enabled : b.enabled === false ? 0 : b.enabled, drop_threshold: b.drop_threshold ?? cur.drop_threshold, gain_threshold: b.gain_threshold ?? cur.gain_threshold });
    await saveRule(p, rule, req.auth.user?.id ?? null);
    return { project: p.id, rule: await ruleFor(p.id) };
  });
  app.delete('/api/v1/projects/:id/rank-alerts', async (req, reply) => {
    const p = await ownProject(req, req.params.id);
    if (!p) return sendError(reply, 404, 'not_found', 'No such project in this workspace.');
    if (manager(req, reply)) return reply;
    const cur = await ruleFor(p.id);
    await saveRule(p, { enabled: 0, drop_threshold: cur.drop_threshold, gain_threshold: cur.gain_threshold }, req.auth.user?.id ?? null);
    return { project: p.id, rule: await ruleFor(p.id) };
  });
  // ---- end r13-seo ----

  // Location codes (Semrush Position Tracking /info/locations, Ahrefs /management/locations). $0: the verified built-in
  // list, or with ?q= a search of the cached DataForSEO list (built-in list when that cache was never loaded).
  app.get('/api/v1/locations', async (req) => {
    const term = String(req.query.q || '').trim();
    if (!term) return { source: 'built-in', count: LOCATIONS.length + TOWN_LOCATIONS.length, locations: [...LOCATIONS, ...TOWN_LOCATIONS].map((l) => ({ code: l.code, name: l.name, type: l.type, short: l.short })), note: 'Verified built-in list. Pass ?q= (two letters or more) to search the full DataForSEO list for ZIP codes, neighborhoods and other states.' };
    const types = req.query.type ? String(req.query.type).split(',').map((x) => x.trim()).filter(Boolean) : null;
    const r = await searchLocations(term, { engine: req.query.engine === 'bing' ? 'bing' : 'google', types, limit: req.query.limit });
    return { source: r.source, fetchedAt: r.fetchedAt || null, count: r.rows.length, locations: r.rows, note: r.note };
  });

  // ---------- tools ----------
  app.get('/api/v1/tools', async (req) => {
    const enabled = await appsFor(req.auth.workspace.id, { plan: req.auth.workspace.plan }); // program P1
    let tools = [...toolList(), ...await customToolList(ws(req).id)].filter(t => allowsRegistryTool(req.auth,t.key)).filter((t) => { const a = findToolkit(t.toolkit)?.app; return !a || enabled.has(a); });
    if (req.query.toolkit) tools = tools.filter((t) => t.toolkit === String(req.query.toolkit));
    return { count: tools.length, toolkits: [
      ...TOOLKITS.filter((t) => enabled.has(t.app) && tools.some(tool => tool.toolkit === t.key)).map((t) => ({ key: t.key, title: t.title })),
      ...(tools.some(t=>t.toolkit==='custom') ? [{key:'custom',title:'Custom tools'}] : []),
    ], gates: GATES, tools };
  });
  app.get('/api/v1/tools/:toolkit/:tool/schema', async (req, reply) => {
    const t = req.params.toolkit === 'custom'
      ? (await customToolList(ws(req).id)).find(item => item.slug === req.params.tool)
      : toolDefinition(req.params.toolkit, req.params.tool);
    const appKey = t && findToolkit(t.toolkit)?.app;
    if (t && allowsRegistryTool(req.auth,t.key) && (!appKey || (await appsFor(ws(req).id, { plan: ws(req).plan })).has(appKey))) return t;
    return sendError(reply, 404, 'unknown_tool', 'GET /api/v1/tools lists the tools enabled for this workspace.');
  });
  // Read-only run with query-string inputs (never spends; run/action/confirm are ignored on GET).
  app.get('/api/v1/tools/:toolkit/:tool', async (req, reply) => {
    const { run, confirm, action, ...args } = req.query || {};
    if (args.competitors) args.competitors = String(args.competitors).split(',');
    const r = await runTool({ auth: req.auth, toolkit: req.params.toolkit, slug: req.params.tool, args, log: req.log });
    return reply.code(r.status).send(r.body);
  });
  app.get('/api/v1/tools/:toolkit/:tool/export.csv', async (req, reply) => {
    const { run, confirm, action, table, ...args } = req.query || {};
    const r = await runTool({ auth: req.auth, toolkit: req.params.toolkit, slug: req.params.tool, args, log: req.log, format: 'csv', table });
    if (!r.csv) return reply.code(r.status).send(r.body);
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${r.filename}"`).send(r.csv);
  });
  app.post('/api/v1/tools/:toolkit/:tool', async (req, reply) => {
    if (config.harness.runtime && req.auth?.kind==='api-key' && Object.keys(req.query||{}).some(k=>/^project/i.test(k))) {
      return sendError(reply,400,'invalid_project_parameter','Put one project identifier in the request body.');
    }
    if (req.params.toolkit === 'field' && req.params.tool === 'board' && req.query?.action === 'create' && body(req).action !== 'create') {
      return sendError(reply, 400, 'action_in_body_required', 'Send "action": "create" and "run": true in the JSON body. No job was created.');
    }
    // 106: ?skip_automations=1 on the URL works as well as in the body.
    const args = req.query?.skip_automations != null ? { ...body(req), skip_automations: req.query.skip_automations } : body(req);
    const r = await runTool({ auth: req.auth, toolkit: req.params.toolkit, slug: req.params.tool, args, log: req.log });
    return reply.code(r.status).send(r.body);
  });

  // ---------- report catalog (Semrush-style discovery: list -> schema -> execute) ----------
  catalogRoutes(app, { sendError });

  // ---------- GoHighLevel-compatible CRM over the native CRM (src/api/ghl.js) ----------
  ghlRoutes(app, { sendError });
  lookerRoutes(app, { sendError }); // /api/v1/looker/* (src/api/looker.js), read-only
  realtyRoutes(app, { sendError }); // realty-flexmls: /api/v1/realty/* (src/api/realty.js)
  if (config.crm.affiliateApi) affiliateRoutes(app, { sendError }); // W8.6: off unless CRM_AFFILIATE_API=1
  if (config.crm.events) eventRoutes(app, { sendError }); // W8.6: off unless CRM_EVENTS=1
  fieldMeasureRoutes(app, { sendError }); // /api/v1/field/measures* (src/api/field-measures.js)
  phoneW92Routes(app, { sendError }); // W9.2 /api/v1/phone/* (src/api/phone-w92.js)
  phoneCallTrackingRoutes(app, { sendError }); // Call tracking /api/v1/phone/* (src/api/phone-calltracking.js)
  siteLiveEditRoutes(app, { sendError }); // SITE_LIVE_EDIT /api/v1/sites/live-edit/* (src/api/site-live-edit.js; routes answer 404 while the flag is off)
  adsW93Routes(app, { sendError }); // Batch T D-A5-039 /api/v1/ads/* (src/api/ads-w93.js)
  socialPlannerApiRoutes(app, { sendError }); // Batch S GHL-289 /api/v1/social/posts (src/api/social-planner-api.js)
  phoneW91Routes(app, { sendError }); // W9.1 /api/v1/phone/messaging, /api/v1/phone/call-hours (src/api/phone-w91.js)
  fieldPlanAccessRoutes(app, { sendError }); // /api/v1/field/jobs/:id/documents, upload-link and /api/v1/field/plan/pages/:id/image (src/api/field-plan-access.js)
  if (config.crm.mediaLibrary) mediaApiRoutes(app, { sendError }); // GHL parity W5.6 (GHL-238): /api/v1/crm/media (CRM_MEDIA_LIBRARY only)
  parityW104Routes(app, { sendError }); // W10.4 (src/api/parity-w104.js): registers only the groups whose flag is on
  calendarApiRoutes(app, { sendError }); // lane B GHL-072 (src/api/calendar-api.js): every route answers 404 while CRM_CALENDAR_SCHEDULE_API is off

  // ---------- actions (form buttons) ----------
  app.get('/api/v1/actions', async () => {
    const actions = actionList(app.routeTable);
    return { count: actions.length, gates: GATES, actions };
  });
  app.post('/api/v1/actions/*', async (req, reply) => {
    const path = '/' + String(req.params['*'] || '').replace(/^\/+/, '');
    const r = await runAction(app, req.auth, path, body(req));
    return reply.code(r.status).send(r.body);
  });

  // ---------- jobs ----------
  app.get('/api/v1/jobs', async (req) => {
    const where = ['workspace_id = ?'];
    const params = [ws(req).id];
    if (req.query.state) { where.push('state = ?'); params.push(String(req.query.state)); }
    if (req.query.type) { where.push('type = ?'); params.push(String(req.query.type)); }
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const rows = await q(`SELECT id, type, state, attempts, run_after, created_at, updated_at, last_error FROM jobs WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ${limit}`, params);
    return { count: rows.length, starters: Object.fromEntries(Object.entries(JOB_STARTERS).map(([k, v]) => [k, { class: v.class, what: v.what }])), types: jobTypes(), jobs: rows };
  });
  app.get('/api/v1/jobs/:id', async (req, reply) => {
    const j = await one('SELECT id, type, state, attempts, run_after, created_at, updated_at, last_error, payload, result FROM jobs WHERE id = ? AND workspace_id = ?', [Number(req.params.id), ws(req).id]);
    if (!j) return sendError(reply, 404, 'not_found', 'No such job in this workspace.');
    return { job: { ...j, payload: parseJson(j.payload), result: parseJson(j.result), done: j.state === 'done' } };
  });
  app.post('/api/v1/jobs', async (req, reply) => {
    const b = body(req);
    const s = JOB_STARTERS[b.type];
    if (!s) return sendError(reply, 400, 'unknown_job', `type must be one of: ${Object.keys(JOB_STARTERS).join(', ')}.`);
    const p = await ownProject(req, b.project);
    if (!p) return sendError(reply, 404, 'unknown_project', 'Send "project": <id> of a project in this workspace.');
    if (s.class === 'spend' && (b.run !== true || b.confirm !== true)) return sendError(reply, 409, 'confirm_required', `${b.type} spends money. Re-send with "run": true and "confirm": true. Plan caps still apply.`);
    const maxBefore = Number((await one('SELECT COALESCE(MAX(id),0) AS m FROM jobs WHERE workspace_id = ?', [ws(req).id])).m);
    let detail;
    if (s.tool) {
      const [toolkit, slug] = s.tool.split('/');
      const r = await runTool({ auth: req.auth, toolkit, slug, args: { project: p.id, run: true, action: s.action, confirm: b.confirm === true }, log: req.log });
      detail = { state: r.body.state, message: r.body.flash || r.body.message || null };
    } else {
      const r = await runAction(app, req.auth, s.path, { project: p.id, run: true, confirm: true });
      detail = { status: r.body.status, flash: r.body.flash };
    }
    const jobs = await q('SELECT id, type, state, run_after FROM jobs WHERE workspace_id = ? AND id > ? ORDER BY id', [ws(req).id, maxBefore]);
    const existing = jobs.length ? [] : await q('SELECT id, type, state, run_after FROM jobs WHERE workspace_id = ? AND state IN ("queued","running") AND JSON_EXTRACT(payload, "$.projectId") = ? ORDER BY id DESC LIMIT 5', [ws(req).id, p.id]);
    return reply.code(jobs.length ? 202 : 200).send({ type: b.type, project: p.id, queued: jobs, already_running: existing, detail, poll: '/api/v1/jobs/<id>' });
  });

  // ---------- reports ----------
  app.get('/api/v1/reports', async (req) => {
    const rows = await q('SELECT id, workspace_id, project_id, name, widgets, schedule, recipient, created_at, last_sent_at FROM reports WHERE workspace_id = ? ORDER BY id DESC', [ws(req).id]);
    // PR #142 review 2: a CRM report shows a caller without money.view no recipient (the share token is never listed).
    const out = [];
    for (const { workspace_id: _w, ...r } of rows) out.push(await moneyLocked({ ...r, workspace_id: ws(req).id }, req.auth?.user, ws(req).id) ? { ...r, recipient: null, locked: true, widgets: parseJson(r.widgets) } : { ...r, widgets: parseJson(r.widgets) });
    return { count: out.length, reports: out };
  });
  app.get('/api/v1/reports/:id', async (req, reply) => {
    const r = await one('SELECT * FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), ws(req).id]);
    if (!r) return sendError(reply, 404, 'not_found', 'No such report in this workspace.');
    const snap = await latestSnapshot(r).catch(() => null);
    const { share_token, share_token_hash, share_token_hint, ...rest } = r;
    if (await moneyLocked(r, req.auth?.user, ws(req).id)) { rest.recipient = null; rest.locked = true; }
    return { report: { ...rest, widgets: parseJson(r.widgets) }, latest_snapshot: snap || null, run: `POST /api/v1/reports/${r.id}/run with "run": true renders it live (may spend, plan caps apply).` };
  });
  app.post('/api/v1/reports/:id/run', async (req, reply) => {
    const r = await one('SELECT * FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), ws(req).id]);
    if (!r) return sendError(reply, 404, 'not_found', 'No such report in this workspace.');
    if (body(req).run !== true) return sendError(reply, 409, 'run_required', 'Rendering a report can make paid calls for un-cached widgets. Re-send with "run": true.');
    const data = await renderReport(r, { log: () => {}, as: 'owner', viewer: req.auth?.user || null });
    // Review 2: the render echoes the report row; the API never returns its share token (the GET strips it too), and a
    // CRM report shows a caller without money.view no recipient.
    if (data?.report) {
      const { share_token: _t, share_token_hash: _h, share_token_hint: _i, ...safe } = data.report;
      if (await moneyLocked(r, req.auth?.user, ws(req).id)) safe.recipient = null;
      data.report = safe;
    }
    return { report: r.id, rendered_at: new Date(), data };
  });
  app.get('/api/v1/reports/:id/export.csv', async (req, reply) => {
    const r = await one('SELECT id FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), ws(req).id]);
    if (!r) return sendError(reply, 404, 'not_found', 'No such report in this workspace.');
    const res = await app.inject({ method: 'GET', url: `/reports/export/${r.id}`, headers: internalHeaders(req.auth) });
    return reply.code(res.statusCode).header('Content-Type', res.headers['content-type'] || 'text/csv; charset=utf-8').header('Content-Disposition', res.headers['content-disposition'] || `attachment; filename="report-${r.id}.csv"`).send(res.body);
  });

  // SEO lane S4: the same report as a server-made PDF or an Excel workbook (binary body, so the raw payload is forwarded).
  for (const [ext, type] of [['pdf', 'application/pdf'], ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']]) {
    app.get(`/api/v1/reports/:id/export.${ext}`, async (req, reply) => {
      const r = await one('SELECT id FROM reports WHERE id = ? AND workspace_id = ?', [Number(req.params.id), ws(req).id]);
      if (!r) return sendError(reply, 404, 'not_found', 'No such report in this workspace.');
      const res = await app.inject({ method: 'GET', url: `/reports/export/${r.id}?format=${ext}`, headers: internalHeaders(req.auth) });
      if (res.statusCode !== 200) return reply.code(res.statusCode).send(res.body);
      return reply.header('Content-Type', type).header('Content-Disposition', res.headers['content-disposition'] || `attachment; filename="report-${r.id}.${ext}"`).send(res.rawPayload);
    });
  }

  // ---------- connectors, usage ----------
  app.get('/api/v1/connectors', async (req) => {
    const rows = await q('SELECT kind, status, updated_at FROM connectors WHERE workspace_id = ?', [ws(req).id]);
    return { env: connectorStatus(), workspace: rows, realty: await realtyPresence(ws(req).id), note: 'Presence only; values are never returned.' }; // realty-flexmls: realty
  });
  app.get('/api/v1/usage', async (req) => {
    const plan = planFor(ws(req));
    const spent = await monthSpend(ws(req).id);
    const ledger = await q('SELECT endpoint, COUNT(*) AS calls, SUM(cached) AS cached, SUM(cost_usd) AS cost FROM usage_ledger WHERE workspace_id = ? AND ts >= DATE_SUB(NOW(), INTERVAL 30 DAY) GROUP BY endpoint ORDER BY cost DESC LIMIT 50', [ws(req).id]);
    // Migration 440: the calling key's own monthly limit and what its paid calls used this month (settled at their
    // charge, pending and uncertain at their estimate), so an agent can check its budget before pressing Run.
    let key = null;
    if (req.auth?.kind === 'api-key' && req.auth.apiKeyId) {
      const row = await one('SELECT k.scopes, k.max_spend_usd_month, (SELECT COALESCE(SUM(CASE WHEN sr.state = "settled" THEN sr.actual_usd ELSE sr.estimated_usd END),0) FROM spend_reservations sr WHERE sr.api_key_id = k.id AND sr.state IN ("settled","reserved","uncertain") AND sr.created_at >= ?) AS used FROM api_keys k WHERE k.id = ? AND k.workspace_id = ?', [monthStartUtc(new Date()), req.auth.apiKeyId, ws(req).id]);
      if (row) {
        const limit = row.max_spend_usd_month == null ? null : Number(row.max_spend_usd_month);
        const used = Number(row.used || 0);
        key = { id: req.auth.apiKeyId, scopes: req.auth.scopes || [], max_spend_usd_month: limit, month_spend_usd: used, remaining_usd: limit == null ? null : Math.max(0, Math.round((limit - used) * 10000) / 10000) };
      }
    }
    return { plan: ws(req).plan, caps: capsOf(plan), month_spend_usd: spent, key, last_30_days: ledger.map((r) => ({ endpoint: r.endpoint, calls: Number(r.calls), cached: Number(r.cached), cost_usd: Number(r.cost) })) };
  });

  // Harness packaging (HARNESS_PACKAGING, default off): the transparency meter — what the workspace's AI
  // and data calls did, from the records that already exist (src/harness/activity.js). 404 while off, so
  // the flag-off surface is exactly the surface that shipped before packaging.
  app.get('/api/v1/harness/activity', async (req, reply) => {
    if (!config.harnessPackagingEnabled) return reply.code(404).send({ error: 'not_found' });
    return workspaceActivity(ws(req).id);
  });

  // ---------- playbook + weekly tasks ----------
  app.get('/api/v1/playbook', async () => loadPlaybook());
  app.get('/api/v1/tasks', async (req, reply) => {
    const p = await ownProject(req, req.query.project);
    if (!p) return sendError(reply, 404, 'unknown_project', 'Send ?project=<id> of a project in this workspace.');
    const week = req.query.week ? new Date(String(req.query.week)) : weekStart();
    return { project: p.id, week_start: week, statuses: TASK_STATUSES, tasks: await listTasks(p, week) };
  });
  app.post('/api/v1/tasks', async (req, reply) => {
    const b = body(req);
    const p = await ownProject(req, b.project);
    if (!p) return sendError(reply, 404, 'unknown_project', 'Send "project": <id> of a project in this workspace.');
    const r = await addTask(ws(req), p, { page: b.page, change: b.change, keyword: b.keyword, effect: b.effect, owner: b.owner || req.auth.user.name || req.auth.user.email, gate: b.gate, score: b.score });
    return r.ok ? reply.code(201).send({ id: r.id }) : sendError(reply, 400, 'not_added', r.error);
  });
  app.patch('/api/v1/tasks/:id', async (req, reply) => {
    const r = await setTaskStatus(ws(req), req.params.id, String(body(req).status || ''));
    return r.ok ? { id: Number(req.params.id), status: body(req).status } : sendError(reply, 400, 'not_updated', r.error || 'Task not found.');
  });
}

export const GATES = {
  read: 'GET endpoints and tool runs without "run" never spend: DataForSEO answers from cache only; refused paid calls are listed in spend.blocked.',
  run: '"run": true is the Run button: paid DataForSEO/Claude calls and writes are allowed, inside the plan caps (Settings > Plan & usage).',
  confirm: '"confirm": true is the price/consent tick box. Publishing or sending (posts, report emails, share links) always needs it; the Social publish gate still runs.',
};

function capsOf(plan) {
  const n = (v) => (v === Infinity ? null : v);
  return { projects: n(plan.projects), keywords: n(plan.keywords), pages: n(plan.pages), data_usd_per_month: n(plan.dataUsdPerMonth), unlimited: plan === PLANS.internal };
}

function parseJson(v) {
  if (v == null || typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return v; }
}
