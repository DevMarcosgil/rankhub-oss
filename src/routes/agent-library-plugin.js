// Fastify route plugin for the Agent Library v1 (flag AGENT_LIBRARY, migration 830).
// Ship dark: mounts ZERO routes unless AGENT_LIBRARY === '1' (or options.enabled).
// Pages: /agents (Classic) and /ros/agents (ROS native) over one JSON API.
// Packages are workspace-scoped; every write is owner/admin only. Another
// workspace's package id is a 404 here, never a 403 — existence does not leak.

import { createAgentLibraryStore, createWorkLogWriter, knownToolNames } from '../agents/library.js';
import { getOrgView } from '../agents/registry.js';
import { orgEnabled, hirePreview, getOrgRollup, getHeartbeatView, getAgentDetail } from '../agents/org.js';
import { renderAgentDetailHtml } from '../agents/detail-view.js';
import { config } from '../config.js';
import { createFlowStore } from '../flows/flow-store.js';
import {
  templatesEnabled, createCompanyTemplateStore, exportCompanyTemplate, importCompanyTemplate, templateMeta,
} from '../agents/templates.js';
import { BUILTIN_TEMPLATES } from '../agents/builtin-templates.js';
import {
  marketEnabled, isMarketCurator, createMarketStore, filterDocumentToPackage,
} from '../agents/market.js';
import { marketTxnEnabled, createMarketTxnStore } from '../agents/market-txn.js';
import { createExclusivityLedger } from '../agents/exclusivity-ledger.js';

export function isAgentLibraryEnabled(env = process.env) {
  return String(env?.AGENT_LIBRARY ?? '0') === '1';
}

function requireScope(req, reply, getScope) {
  const scope = typeof getScope === 'function' ? getScope(req) : req.packScope || null;
  if (!scope || !scope.workspaceId || !scope.projectId) {
    reply.code(401).send({ ok: false, error: 'unauthorized_scope_required' });
    return null;
  }
  return scope;
}

// Owner/admin only (the brief's rule). Session users carry a role; anything
// without a role to check (an API-key scope) is left to the scope gate, the
// same posture as the Flows plugin.
function requireManager(req, reply) {
  const role = req.auth?.user?.role;
  if (role && !['owner', 'admin'].includes(role)) {
    reply.code(403).send({ ok: false, error: 'owner_or_admin_required' });
    return false;
  }
  return true;
}

function sendErr(reply, err) {
  const code = Number(err?.statusCode || 500);
  return reply.code(code).send({ ok: false, error: err?.code || (code >= 500 ? 'internal_error' : 'bad_request'), message: err?.message || 'error' });
}

export function mountAgentLibrary(app, {
  getScope, pool = null, inMemory = false, env = process.env, enabled = undefined,
} = {}) {
  const isOn = enabled !== undefined ? Boolean(enabled) : isAgentLibraryEnabled(env);
  if (!isOn) return { mounted: false, routeCount: 0 };

  const flowStore = createFlowStore({ pool, inMemory });
  const store = createAgentLibraryStore({ pool, inMemory, flowStore, workLog: createWorkLogWriter(pool) });
  // W7 Stage 2 — Company Templates (AGENT_TEMPLATES, migration 890): routes and
  // page sections exist only while the flag is on, the org-wave pattern.
  const templatesOn = templatesEnabled();
  const templateStore = templatesOn ? createCompanyTemplateStore({ pool, inMemory, workLog: createWorkLogWriter(pool) }) : null;
  // W7 Stage 3 — Agent Market (AGENT_MARKET, migration 891): routes and page
  // sections exist only while the flag is on. The market sells Stage 2
  // template documents, so it also needs the template store to resolve a
  // seller's saved templates into listings.
  const marketOn = marketEnabled();
  const marketStore = marketOn ? createMarketStore({ pool, inMemory, workLog: createWorkLogWriter(pool) }) : null;
  // Harness Stage 8 — Market Transactability (HARNESS_MARKET_TXN, migration
  // 913): rides the market; mounts only while BOTH flags are on. The txn
  // store moves Stage 3's pending_collection sales through Stripe Connect;
  // the ledger enforces the 3-per-trade-per-area exclusivity at purchase.
  const txnOn = marketOn && marketTxnEnabled();
  const txnStore = txnOn ? createMarketTxnStore({ pool, inMemory, workLog: createWorkLogWriter(pool) }) : null;
  const ledger = txnOn ? createExclusivityLedger({ pool, inMemory }) : null;

  // The curator is the platform pattern (owner/admin + platformAdminUserIds),
  // judged on the session user when there is one; an API-key scope carries
  // its user id and no role, so it can curate only when the scope itself was
  // minted for a platform admin — in practice curation is a session act.
  function curatorOf(req, scope) {
    if (req.auth?.user) return isMarketCurator(req.auth);
    return false;
  }

  async function marketLocals(req, scope) {
    if (!marketOn || !marketStore) return null;
    const [liveRaw, mine] = await Promise.all([
      marketStore.listLiveListings(),
      marketStore.listOwnListings(scope),
    ]);
    const live = liveRaw.map((l) => ({ ...l, own: l.seller_workspace_id === scope.workspaceId }));
    const isCurator = curatorOf(req, scope);
    const sales = await marketStore.listSalesForSeller(scope);
    const purchases = await marketStore.listPurchasesForBuyer(scope);
    // Stage 8: the txn block exists only while HARNESS_MARKET_TXN is on —
    // payout account state, the caller's exclusivity standing (counts only),
    // and per-sale collection state for the caller's own sales/purchases.
    let txn = null;
    if (txnOn && txnStore) {
      const collections = {};
      for (const s of [...sales, ...purchases]) {
        const t = await txnStore.salesAdapter.getSale(s.id).catch(() => null);
        if (t) collections[s.id] = { collection_status: t.collection_status, collected_at: t.collected_at };
      }
      txn = {
        stripe_configured: txnStore.stripeConfigured(),
        connect: await txnStore.getConnect(scope),
        exclusivity: ledger ? await ledger.status(scope.workspaceId).catch(() => null) : null,
        collections,
      };
    }
    return {
      live, mine, isCurator,
      queue: isCurator ? await marketStore.listPendingListings() : null,
      sales, purchases, txn,
    };
  }

  async function templateCatalog(scope) {
    const builtins = BUILTIN_TEMPLATES.map((d) => templateMeta(d, 'builtin'));
    const saved = templateStore ? await templateStore.listTemplates(scope) : [];
    return [...builtins, ...saved];
  }

  async function resolveTemplateDocument(scope, slug) {
    if (templateStore) {
      const own = await templateStore.getTemplate(scope, slug);
      if (own) return { document: own.document, origin: 'saved' };
    }
    const builtin = BUILTIN_TEMPLATES.find((d) => d.slug === String(slug || ''));
    return builtin ? { document: builtin, origin: 'builtin' } : null;
  }

  async function projectInWorkspace(workspaceId, projectId) {
    if (!pool) return Number(projectId) > 0;
    const [rows] = await pool.query('SELECT id FROM projects WHERE id = ? AND workspace_id = ? LIMIT 1', [Number(projectId), workspaceId]);
    return rows.length > 0;
  }

  async function workspaceProjects(workspaceId) {
    if (!pool) return [];
    const [rows] = await pool.query('SELECT id, name FROM projects WHERE workspace_id = ? ORDER BY id', [workspaceId]);
    return rows.map((r) => ({ id: Number(r.id), name: r.name }));
  }

  async function hiresWithNames(scope) {
    const hires = await store.listHires(scope);
    const out = [];
    for (const h of hires) {
      const pkg = await store.getPackage(scope, h.package_id);
      out.push({ ...h, package_name: pkg?.name || `(deleted package ${h.package_id})`, flows: await store.listHireFlows(scope, h.id) });
    }
    return out;
  }

  async function orgForScope(scope) {
    let projects = await workspaceProjects(scope.workspaceId);
    if (!projects.length && scope.projectId) projects = [{ id: scope.projectId, name: scope.projectName || '' }];
    // Harness Wave 7 (HARNESS_ORG): the org view gains the per-role budget
    // rollup (caps from migration 845, month-to-date bars) and the heartbeat
    // lines. With the flag off the payload is exactly the registry's own.
    if (!orgEnabled()) return getOrgView(store, scope, projects);
    const org = await getOrgRollup(scope.workspaceId, store, scope, projects);
    org.heartbeat = await getHeartbeatView(scope.workspaceId).catch(() => null);
    return org;
  }

  // ---- Classic page -------------------------------------------------------
  app.get('/agents', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const packages = await store.listPackages(scope, { includeRetired: true });
    const hires = await hiresWithNames(scope);
    const projects = await workspaceProjects(scope.workspaceId);
    const org = await orgForScope(scope);
    const templates = templatesOn ? await templateCatalog(scope) : null;
    const market = await marketLocals(req, scope);
    const locals = {
      title: 'Agent Library',
      vm: { head: { title: 'Agent Library', tabs: [], actions: [] } },
      input: {},
      tool: { id: 'agent-library', slug: 'agents', title: 'Agent Library', name: 'Agent Library', blurb: 'Save an agent once, hire it into any project', description: 'Save an agent once, hire it into any project', inputs: [] },
      toolkit: { id: 'ros', key: 'field', title: 'Field', name: 'All Apps' },
      toolPath: () => '/agents',
      query: req.query || {},
      project: req.project || { id: scope.projectId, name: scope.projectName || 'Active Business', brand_key: scope.brandKey || 'default' },
      auth: req.auth || { userId: scope.userId || null },
      packages, hires, projects, org, projectId: scope.projectId,
      templates, templatesEnabled: templatesOn,
      market, marketEnabled: marketOn,
      tools: [...knownToolNames()].sort(),
      canManage: !req.auth?.user?.role || ['owner', 'admin'].includes(req.auth.user.role),
    };
    if (typeof reply.page === 'function') return reply.page('agents/index.ejs', locals);
    if (typeof reply.view === 'function') return reply.view('agents/index.ejs', { ...locals, icon: () => '' });
    return reply.send({ ok: true, view: 'agents/index.ejs', package_count: packages.length, hire_count: hires.length, org });
  });

  // ---- ROS native page ----------------------------------------------------
  app.get('/ros/agents', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const packages = await store.listPackages(scope, { includeRetired: true });
    const hires = await hiresWithNames(scope);
    const org = await orgForScope(scope);
    const templates = templatesOn ? await templateCatalog(scope) : null;
    const market = await marketLocals(req, scope);
    const payload = {
      ok: true, shell: 'ros', project_id: scope.projectId, project_name: scope.projectName || null,
      packages, hires, org, templates, templatesEnabled: templatesOn,
      market, marketEnabled: marketOn,
    };
    if (typeof reply.view === 'function') {
      let shell = {};
      try {
        const { buildRosNativeShellLocals } = await import('../ros/ros-native-shell.js');
        shell = buildRosNativeShellLocals(req, { project: { brand_key: scope.brandKey || 'default' } }, {
          projectId: scope.projectId,
          classicHref: `/agents?project=${scope.projectId}`,
          backHref: `/library/app/agent-library?project=${scope.projectId}`,
          backLabel: 'App Library',
        });
      } catch { shell = {}; }
      return reply.view('ros/page-agents.ejs', {
        ...shell, ...payload, pageTitle: 'Agent Library', projectId: scope.projectId,
        brandKey: shell.brandKey || (scope.brandKey === 'crr' ? 'crr' : 'default'),
      });
    }
    if (typeof reply.page === 'function') return reply.page('ros/page-agents.ejs', { ...payload, pageTitle: 'Agent Library', projectId: scope.projectId });
    return reply.send(payload);
  });

  // ---- Per-Agent Detail Pages (Classic & ROS) ------------------------------
  app.get('/agents/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const projects = await workspaceProjects(scope.workspaceId);
    const detail = await getAgentDetail(scope.workspaceId, store, scope, req.params.id, projects);
    if (!detail) return reply.code(404).send({ ok: false, error: 'package_not_found' });
    const detailHtml = renderAgentDetailHtml(detail, {
      shell: 'classic',
      projectId: scope.projectId,
      backHref: `/agents?project=${scope.projectId}`,
      harnessHref: config.harness?.tab ? `/harness?project=${scope.projectId}` : null,
      sopsHref: config.harness?.sops ? `/harness/sops?project=${scope.projectId}` : null,
      keysHref: `/settings/api-keys?project=${scope.projectId}`,
    });
    const locals = {
      title: `${detail.package.name} — Agent Library`,
      vm: { head: { title: detail.package.name, tabs: [], actions: [] } },
      input: {},
      tool: { id: 'agent-library', slug: 'agents', title: 'Agent Library', name: 'Agent Library', blurb: detail.package.role || 'Agent package detail', description: detail.package.role || 'Agent package detail', inputs: [] },
      toolkit: { id: 'ros', key: 'field', title: 'Field', name: 'All Apps' },
      toolPath: () => '/agents',
      query: req.query || {},
      project: req.project || { id: scope.projectId, name: scope.projectName || 'Active Business', brand_key: scope.brandKey || 'default' },
      auth: req.auth || { userId: scope.userId || null },
      projectId: scope.projectId,
      detail,
      detailHtml,
    };
    if (typeof reply.page === 'function') return reply.page('agents/detail.ejs', locals);
    if (typeof reply.view === 'function') return reply.view('agents/detail.ejs', { ...locals, icon: () => '' });
    return reply.send({ ok: true, view: 'agents/detail.ejs', detail });
  });

  app.get('/ros/agents/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const projects = await workspaceProjects(scope.workspaceId);
    const detail = await getAgentDetail(scope.workspaceId, store, scope, req.params.id, projects);
    if (!detail) return reply.code(404).send({ ok: false, error: 'package_not_found' });
    const detailHtml = renderAgentDetailHtml(detail, {
      shell: 'ros',
      projectId: scope.projectId,
      backHref: `/ros/agents?project=${scope.projectId}`,
      harnessHref: config.harness?.tab ? `/ros/harness?project=${scope.projectId}` : null,
      sopsHref: config.harness?.sops ? `/ros/settings/sops?project=${scope.projectId}` : null,
      keysHref: `/ros/settings/api-mcp?project=${scope.projectId}`,
    });
    if (typeof reply.view === 'function') {
      let shell = {};
      try {
        const { buildRosNativeShellLocals } = await import('../ros/ros-native-shell.js');
        shell = buildRosNativeShellLocals(req, { project: { brand_key: scope.brandKey || 'default' } }, {
          projectId: scope.projectId,
          classicHref: `/agents/${detail.package.id}?project=${scope.projectId}`,
          backHref: `/ros/agents?project=${scope.projectId}`,
          backLabel: 'Agent Library',
        });
      } catch { shell = {}; }
      return reply.view('ros/page-agent-detail.ejs', {
        ...shell, ok: true, shell: 'ros', pageTitle: detail.package.name,
        projectId: scope.projectId, detail, detailHtml,
        brandKey: shell.brandKey || (scope.brandKey === 'crr' ? 'crr' : 'default'),
      });
    }
    if (typeof reply.page === 'function') return reply.page('ros/page-agent-detail.ejs', { ok: true, shell: 'ros', pageTitle: detail.package.name, projectId: scope.projectId, detail, detailHtml });
    return reply.send({ ok: true, shell: 'ros', detail });
  });

  // ---- JSON API ------------------------------------------------------------
  app.get('/api/agents/tools', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    return reply.send({ ok: true, tools: [...knownToolNames()].sort() });
  });

  // Agent Registry: the org view over this workspace's packages and hires.
  app.get('/api/agents/org', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    return reply.send({ ok: true, org: await orgForScope(scope) });
  });

  app.get('/api/agents/packages', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const packages = await store.listPackages(scope, {
      search: req.query?.search || '',
      includeRetired: String(req.query?.include_retired || '0') === '1',
    });
    return reply.send({ ok: true, packages });
  });

  app.post('/api/agents/packages', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireManager(req, reply)) return;
    try {
      const pkg = await store.createPackage(scope, req.body || {});
      return reply.code(201).send({ ok: true, package: pkg });
    } catch (err) { return sendErr(reply, err); }
  });

  app.get('/api/agents/packages/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const pkg = await store.getPackage(scope, req.params.id);
    if (!pkg) return reply.code(404).send({ ok: false, error: 'package_not_found' });
    return reply.send({ ok: true, package: pkg });
  });

  app.get('/api/agents/packages/:id/detail', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const projects = await workspaceProjects(scope.workspaceId);
    const detail = await getAgentDetail(scope.workspaceId, store, scope, req.params.id, projects);
    if (!detail) return reply.code(404).send({ ok: false, error: 'package_not_found' });
    return reply.send({ ok: true, detail });
  });

  app.patch('/api/agents/packages/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireManager(req, reply)) return;
    try {
      const pkg = await store.updatePackage(scope, req.params.id, req.body || {});
      if (!pkg) return reply.code(404).send({ ok: false, error: 'package_not_found' });
      return reply.send({ ok: true, package: pkg });
    } catch (err) { return sendErr(reply, err); }
  });

  app.post('/api/agents/packages/:id/duplicate', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireManager(req, reply)) return;
    try {
      const pkg = await store.duplicatePackage(scope, req.params.id);
      if (!pkg) return reply.code(404).send({ ok: false, error: 'package_not_found' });
      return reply.code(201).send({ ok: true, package: pkg });
    } catch (err) { return sendErr(reply, err); }
  });

  app.delete('/api/agents/packages/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireManager(req, reply)) return;
    const ok = await store.deletePackage(scope, req.params.id);
    if (!ok) return reply.code(404).send({ ok: false, error: 'package_not_found' });
    return reply.send({ ok: true, deleted: true });
  });

  app.post('/api/agents/packages/:id/status', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireManager(req, reply)) return;
    try {
      const pkg = await store.setPackageStatus(scope, req.params.id, String(req.body?.status || ''));
      if (!pkg) return reply.code(404).send({ ok: false, error: 'package_not_found' });
      return reply.send({ ok: true, package: pkg });
    } catch (err) { return sendErr(reply, err); }
  });

  app.post('/api/agents/packages/:id/hire', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireManager(req, reply)) return;
    const targetProjectId = Number(req.body?.project_id) || scope.projectId;
    if (!(await projectInWorkspace(scope.workspaceId, targetProjectId))) {
      return reply.code(404).send({ ok: false, error: 'project_not_found' });
    }
    try {
      const out = await store.hirePackage(
        { workspaceId: scope.workspaceId, projectId: targetProjectId, userId: scope.userId ?? null },
        req.params.id,
        {
          kill_criteria: Array.isArray(req.body?.kill_criteria) ? req.body.kill_criteria : null,
          // Wave 7: the cap confirmed on the hire screen snapshots onto the
          // hire. Only read when the org flag is on; the field is ignored
          // (package cap applies) while it is off.
          ...(orgEnabled() && 'budget_cap_cents' in (req.body || {}) ? { budget_cap_cents: req.body.budget_cap_cents } : {}),
        });
      if (!out) return reply.code(404).send({ ok: false, error: 'package_not_found' });
      return reply.code(201).send({ ok: true, hire: out.hire, flows: out.flows, members: out.members });
    } catch (err) { return sendErr(reply, err); }
  });

  // Harness Wave 7 (HARNESS_ORG): the hire flow's read surfaces — registered
  // only while the flag is on, so with it off these routes do not exist.
  if (orgEnabled()) {
    // The one-screen hire confirmation: package + role + cap + gates, exactly
    // what a hire will snapshot — permissions visible BEFORE the owner hires.
    app.get('/api/agents/packages/:id/hire-preview', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      const pkg = await store.getPackage(scope, req.params.id);
      if (!pkg) return reply.code(404).send({ ok: false, error: 'package_not_found' });
      return reply.send({ ok: true, preview: hirePreview(pkg) });
    });

    // Heartbeat view: presentation over the Flows dispatcher + scheduler.
    app.get('/api/agents/heartbeat', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      return reply.send({ ok: true, heartbeat: await getHeartbeatView(scope.workspaceId) });
    });
  }

  // W7 Stage 2 — Company Templates (AGENT_TEMPLATES): registered only while
  // the flag is on, so with it off these routes do not exist. A saved template
  // belongs to its workspace: another workspace's slug is a 404, never a 403.
  if (templatesOn) {
    app.get('/api/agents/templates', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      return reply.send({ ok: true, templates: await templateCatalog(scope) });
    });

    app.get('/api/agents/templates/:slug', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      const found = await resolveTemplateDocument(scope, req.params.slug);
      if (!found) return reply.code(404).send({ ok: false, error: 'template_not_found' });
      return reply.send({ ok: true, template: templateMeta(found.document, found.origin), document: found.document });
    });

    // Export THIS workspace's setup (packages + the scope project's SOPs + the
    // flows those packages bind) into a saved template document.
    app.post('/api/agents/templates/export', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      const anchorProjectId = Number(req.body?.project_id) || scope.projectId;
      if (!(await projectInWorkspace(scope.workspaceId, anchorProjectId))) {
        return reply.code(404).send({ ok: false, error: 'project_not_found' });
      }
      try {
        const anchorScope = { workspaceId: scope.workspaceId, projectId: anchorProjectId, userId: scope.userId ?? null };
        const { document, report } = await exportCompanyTemplate({
          scope: anchorScope, name: req.body?.name || null, description: req.body?.description || '',
          libraryStore: store, flowStore,
        });
        const saved = await templateStore.saveTemplate(scope, document, { sourceWorkspaceId: scope.workspaceId });
        return reply.code(201).send({ ok: true, template: saved, document, report });
      } catch (err) { return sendErr(reply, err); }
    });

    // Install a template into this workspace: by slug (a built-in or one of
    // this workspace's saved templates) or by posting the document itself
    // (the file-transfer path between workspaces). Structure only — flows
    // land as drafts, packages as drafts, SOPs into the target project's
    // binder; the install report names every create / skip / drop / error.
    app.post('/api/agents/templates/import', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      const targetProjectId = Number(req.body?.project_id) || scope.projectId;
      if (!(await projectInWorkspace(scope.workspaceId, targetProjectId))) {
        return reply.code(404).send({ ok: false, error: 'project_not_found' });
      }
      try {
        let document = req.body?.template || null;
        if (!document && req.body?.slug) {
          const found = await resolveTemplateDocument(scope, req.body.slug);
          if (!found) return reply.code(404).send({ ok: false, error: 'template_not_found' });
          document = found.document;
        }
        if (!document) return reply.code(400).send({ ok: false, error: 'template_required', message: 'post a template slug or the template document itself' });
        const report = await importCompanyTemplate({
          scope: { workspaceId: scope.workspaceId, projectId: targetProjectId, userId: scope.userId ?? null },
          document, libraryStore: store, flowStore,
        });
        return reply.code(201).send({ ok: true, report });
      } catch (err) { return sendErr(reply, err); }
    });

    app.delete('/api/agents/templates/:slug', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      const ok = await templateStore.deleteTemplate(scope, req.params.slug);
      if (!ok) return reply.code(404).send({ ok: false, error: 'template_not_found' });
      return reply.send({ ok: true, deleted: true });
    });
  }

  // W7 Stage 3 — Agent Market (AGENT_MARKET): registered only while the flag
  // is on. Browse serves live listings as meta only — the payload is never in
  // a browse response. A seller's own non-live listings are visible only to
  // the seller's workspace (another workspace gets a 404, never a 403).
  // Approve/reject are curator-only (platform pattern); there is no route by
  // which a seller can move their own listing live.
  if (marketOn) {
    app.get('/api/agents/market/listings', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (String(req.query?.queue || '0') === '1') {
        if (!curatorOf(req, scope)) return reply.code(403).send({ ok: false, error: 'curator_required' });
        return reply.send({ ok: true, listings: await marketStore.listPendingListings(), queue: true });
      }
      if (String(req.query?.mine || '0') === '1') {
        return reply.send({ ok: true, listings: await marketStore.listOwnListings(scope), mine: true });
      }
      return reply.send({ ok: true, listings: await marketStore.listLiveListings() });
    });

    app.get('/api/agents/market/listings/:id', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      const own = await marketStore.getOwnListing(scope, req.params.id);
      if (own) return reply.send({ ok: true, listing: own });
      const live = await marketStore.getLiveListing(req.params.id);
      if (live) return reply.send({ ok: true, listing: live });
      if (curatorOf(req, scope)) {
        const pending = (await marketStore.listPendingListings()).find((l) => l.id === Number(req.params.id));
        if (pending) return reply.send({ ok: true, listing: pending });
      }
      return reply.code(404).send({ ok: false, error: 'listing_not_found' });
    });

    // Create a listing from the seller's OWN saved template or OWN package.
    // A package listing is built by exporting this workspace's setup and
    // cutting the document down to that package's closure (market.js) — the
    // artifact is a Stage 2 template document either way, and the scanner
    // gates it inside createListing.
    app.post('/api/agents/market/listings', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      try {
        let document = null;
        let kind = 'template';
        if (req.body?.template_slug) {
          if (!templateStore) return reply.code(404).send({ ok: false, error: 'template_not_found' });
          const own = await templateStore.getTemplate(scope, String(req.body.template_slug));
          if (!own) return reply.code(404).send({ ok: false, error: 'template_not_found' });
          document = own.document;
        } else if (req.body?.package_id) {
          kind = 'package';
          const pkg = await store.getPackage(scope, req.body.package_id);
          if (!pkg) return reply.code(404).send({ ok: false, error: 'package_not_found' });
          const exported = await exportCompanyTemplate({ scope, libraryStore: store, flowStore });
          document = filterDocumentToPackage(exported.document, pkg.slug);
        } else {
          return reply.code(400).send({ ok: false, error: 'listing_source_required', message: 'name a saved template (template_slug) or one of your packages (package_id)' });
        }
        const listing = await marketStore.createListing(scope, {
          kind,
          title: req.body?.title || undefined,
          description: req.body?.description || '',
          price_cents: req.body?.price_cents,
          document,
        });
        return reply.code(201).send({ ok: true, listing });
      } catch (err) { return sendErr(reply, err); }
    });

    app.patch('/api/agents/market/listings/:id', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      try {
        const listing = await marketStore.updateListing(scope, req.params.id, {
          ...(req.body?.title !== undefined ? { title: req.body.title } : {}),
          ...(req.body?.description !== undefined ? { description: req.body.description } : {}),
          ...(req.body?.price_cents !== undefined ? { price_cents: req.body.price_cents } : {}),
        });
        return reply.send({ ok: true, listing });
      } catch (err) { return sendErr(reply, err); }
    });

    app.post('/api/agents/market/listings/:id/submit', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      try {
        return reply.send({ ok: true, listing: await marketStore.submitListing(scope, req.params.id) });
      } catch (err) { return sendErr(reply, err); }
    });

    app.post('/api/agents/market/listings/:id/retire', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      try {
        return reply.send({ ok: true, listing: await marketStore.retireListing(scope, req.params.id) });
      } catch (err) { return sendErr(reply, err); }
    });

    // Curation. The curator gate is the platform pattern, NOT the seller's
    // manager gate: an ordinary owner/admin who is not a platform admin gets
    // a 403 here, including the listing's own seller.
    app.post('/api/agents/market/listings/:id/approve', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!curatorOf(req, scope)) return reply.code(403).send({ ok: false, error: 'curator_required' });
      try {
        return reply.send({ ok: true, listing: await marketStore.approveListing(req.params.id) });
      } catch (err) { return sendErr(reply, err); }
    });

    app.post('/api/agents/market/listings/:id/reject', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!curatorOf(req, scope)) return reply.code(403).send({ ok: false, error: 'curator_required' });
      try {
        return reply.send({ ok: true, listing: await marketStore.rejectListing(req.params.id, String(req.body?.reason || '')) });
      } catch (err) { return sendErr(reply, err); }
    });

    // Purchase: the payload crosses into the buyer's workspace here and only
    // here — re-scanned at the gate, installed through the Stage 2 path,
    // with the 5% split recorded on the sale. Stage 8 adds the exclusivity
    // gate in front of it (a 4th business on the buyer's declared
    // trade+area is refused BEFORE any sale exists) and the ledger grant
    // behind it; a buyer who never declared a pair buys as in Stage 3 and
    // the response says so — no seat is silently granted or denied.
    app.post('/api/agents/market/listings/:id/purchase', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      const targetProjectId = Number(req.body?.project_id) || scope.projectId;
      if (!(await projectInWorkspace(scope.workspaceId, targetProjectId))) {
        return reply.code(404).send({ ok: false, error: 'project_not_found' });
      }
      try {
        let declared = null;
        if (txnOn && ledger) {
          declared = await ledger.status(scope.workspaceId).catch(() => null);
          if (declared?.pair) await ledger.assertCanGrant(scope.workspaceId);
        }
        const { sale, report } = await marketStore.purchaseListing({
          buyerScope: { workspaceId: scope.workspaceId, projectId: targetProjectId, userId: scope.userId ?? null },
          listingId: req.params.id, libraryStore: store, flowStore,
        });
        let exclusivity;
        if (txnOn && ledger) {
          if (declared?.pair) {
            const g = await ledger.grant({ workspaceId: scope.workspaceId, kind: 'market_sale', refId: sale.id });
            exclusivity = { granted: g.granted, existing: g.existing, taken: g.taken, cap: declared.cap };
          } else {
            exclusivity = { granted: false, reason: 'pair_undeclared' };
          }
        }
        return reply.code(201).send({ ok: true, sale, report, ...(exclusivity ? { exclusivity } : {}) });
      } catch (err) { return sendErr(reply, err); }
    });

    app.get('/api/agents/market/sales', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      return reply.send({
        ok: true,
        sales: await marketStore.listSalesForSeller(scope),
        purchases: await marketStore.listPurchasesForBuyer(scope),
      });
    });
  }

  // Harness Stage 8 — Market Transactability (HARNESS_MARKET_TXN): the
  // Connect + ledger surfaces, registered only while BOTH flags are on.
  // Every route is the caller's own workspace (another workspace's sale is
  // a 404 inside the store); the webhook is the one unauthenticated route —
  // its auth is the Stripe signature, verified before anything is read.
  if (marketOn && txnOn) {
    app.get('/api/agents/market/connect', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      return reply.send({ ok: true, stripe_configured: txnStore.stripeConfigured(), connect: await txnStore.getConnect(scope) });
    });

    app.post('/api/agents/market/connect/onboard', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      try {
        const base = String(config.appUrl || '').replace(/\/$/, '');
        const out = await txnStore.beginOnboarding(scope, {
          email: req.auth?.user?.email || null,
          returnUrl: `${base}/agents?project=${scope.projectId}`,
          refreshUrl: `${base}/agents?project=${scope.projectId}`,
        });
        return reply.send({ ok: true, ...out });
      } catch (err) { return sendErr(reply, err); }
    });

    app.post('/api/agents/market/connect/refresh', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      try {
        return reply.send({ ok: true, connect: await txnStore.refreshConnect(scope) });
      } catch (err) { return sendErr(reply, err); }
    });

    app.get('/api/agents/market/exclusivity', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      return reply.send({
        ok: true,
        exclusivity: await ledger.status(scope.workspaceId),
        own: await ledger.listOwn(scope.workspaceId),
      });
    });

    app.post('/api/agents/market/sales/:id/checkout', async (req, reply) => {
      const scope = requireScope(req, reply, getScope);
      if (!scope) return;
      if (!requireManager(req, reply)) return;
      try {
        const base = String(config.appUrl || '').replace(/\/$/, '');
        const out = await txnStore.startCheckout({
          buyerScope: scope, saleId: req.params.id,
          successUrl: `${base}/agents?project=${scope.projectId}`,
          cancelUrl: `${base}/agents?project=${scope.projectId}`,
        });
        return reply.send({ ok: true, url: out.url, session_id: out.session_id });
      } catch (err) { return sendErr(reply, err); }
    });

    // Stripe webhook: raw body (signature verification needs the exact
    // bytes), so this route lives in its own encapsulated scope with a
    // buffer parser — the billing module's pattern. The response carries
    // no sale data: Stripe is not a reader of the ledger.
    app.register(async (hooks) => {
      hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
      hooks.post('/api/agents/market/webhooks/stripe', async (req, reply) => {
        try {
          const out = await txnStore.handleWebhook(req.body, req.headers['stripe-signature']);
          return reply.send({ ok: true, applied: out.applied, ...(out.reason ? { reason: out.reason } : {}) });
        } catch (err) { return sendErr(reply, err); }
      });
    });
  }

  app.get('/api/agents/hires', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    return reply.send({ ok: true, hires: await hiresWithNames(scope) });
  });

  app.post('/api/agents/hires/:id/status', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireManager(req, reply)) return;
    try {
      const hire = await store.setHireStatus(scope, req.params.id, String(req.body?.status || ''));
      if (!hire) return reply.code(404).send({ ok: false, error: 'hire_not_found' });
      return reply.send({ ok: true, hire });
    } catch (err) { return sendErr(reply, err); }
  });

  return { mounted: true, routeCount: (orgEnabled() ? 18 : 16) + (templatesOn ? 5 : 0) + (marketOn ? 10 : 0) + (txnOn ? 6 : 0), store };
}
