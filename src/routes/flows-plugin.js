// Fastify Route Plugin for RankHub Flows (n8n 3.x Parity + Wave 2 + RankHub 7 Laws)
// Ship Dark: Only mounts routes when env.RANKHUB_FLOWS === '1' (or options.enabled === true).
// Zero routes registered when flag is OFF.
// Wave 1 + Wave 2: Publish/Unpublish, Idempotency-Key, Evaluations (/eval-runs), .n8np bundles,
// MCP tool manifest, Version History & Diffs/Restore, Durable DB Scheduler, Reusable AI Agents,
// Command Bar Assistant, and CRM Workflows + Vault bridge.

import { listNodeCatalog } from '../flows/node-registry.js';
import { createGoogleSheetsAdapter } from '../flows/google-sheets.js';
import { resolveExternalHttpAdapter } from '../flows/external-http.js';
import { executeWorkflow } from '../flows/engine.js';
import { createFlowStore } from '../flows/flow-store.js';
import { createVersionStore, diffWorkflowGraphs } from '../flows/versions.js';
import { createDurableScheduler } from '../flows/scheduler.js';
import { createAgentStore, runFlowAgent, handleAssistantCommand } from '../flows/agents.js';
import { createCrmAndVaultBridge } from '../flows/crm-bridge.js';
import { createCredentialStore } from '../flows/credentials.js';
import { createDataTablesStore } from '../flows/data-tables.js';
import { createVariablesStore } from '../flows/variables.js';
import { createFormsStore, validateFormSubmission, renderHostedFormHtml } from '../flows/forms.js';
import { computeFlowInsights } from '../flows/insights.js';
import { createWaitResumeStore } from '../flows/wait-resume.js';
import { createTagsStore } from '../flows/tags.js';
import { createQueueWorker } from '../flows/queue-worker.js';
import { requireFlowPermission } from '../flows/rbac.js';
import { createAuditAndPruneStore } from '../flows/audit-and-prune.js';
import { createCustomNodesStore } from '../flows/custom-nodes.js';
import { lintWorkflowGraph } from '../flows/linter.js';
import { createFlowEventBus } from '../flows/event-bus.js';
import { createEnvironmentPromotionStore } from '../flows/environments.js';
import { buildRankHubFlowsOpenApiSpec } from '../flows/openapi.js';
import { diffExecutions } from '../flows/trace-diff.js';
import { replayExecutionFromNode } from '../flows/replay-from-node.js';
import { exportProjectSnapshot, restoreProjectSnapshot } from '../flows/backup-restore.js';
import { renderPrometheusMetrics } from '../flows/metrics.js';
import { searchMarketplace, getMarketplaceBlueprint } from '../flows/marketplace.js';
import {
  importN8nWorkflowJson,
  exportToN8nWorkflowJson,
  exportN8npBundle,
  importN8npBundle,
  buildMcpToolManifest,
} from '../flows/n8n-interop.js';
import { runWorkflowEvaluation } from '../flows/evaluations.js';
import { createFlowDispatcher, registerFlowsDispatcher } from '../flows/dispatcher.js';
import { ensureFlowsScheduleJobs } from '../flows/dispatcher-job.js';
import { STARTER_FLOW_TEMPLATES, getStarterTemplateByKey } from '../flows/templates.js';
import { ROUTINE_CATALOG, getRoutine, listRoutinesForEnv, isRoutinesEnabled, runRoutineScan, createRoutineFindingsStore } from '../flows/routines.js';
import { RSI_FLAG, isRsiSeoAeoEnabled } from '../flows/rsi-seo.js';

export function isRankHubFlowsEnabled(env = process.env) {
  return String(env?.RANKHUB_FLOWS ?? '0') === '1';
}

function requireScope(req, reply, getScope) {
  const scope = typeof getScope === 'function' ? getScope(req) : req.packScope || null;
  if (!scope || !scope.workspaceId || !scope.projectId) {
    reply.code(401).send({ ok: false, error: 'unauthorized_scope_required' });
    return null;
  }
  return scope;
}

export function mountRankHubFlows(app, {
  getScope,
  pool = null,
  inMemory = false,
  spineAdapters = null,
  crmWorkflowsAdapter = null,
  vaultAdapter = null,
  llmAdapter = null,
  externalHttpAdapter = null,
  googleSheetsAdapter = null,
  env = process.env,
  enabled = undefined,
} = {}) {
  const isOn = enabled !== undefined ? Boolean(enabled) : isRankHubFlowsEnabled(env);
  if (!isOn) {
    return { mounted: false, routeCount: 0, scheduler: null };
  }

  const store = createFlowStore({ pool, inMemory });
  const versionStore = createVersionStore({ pool, inMemory });
  const scheduler = createDurableScheduler({ pool, inMemory });
  const agentStore = createAgentStore({ pool, inMemory });
  const credentialStore = createCredentialStore({ pool, inMemory, env });
  const dataTablesStore = createDataTablesStore({ pool, inMemory });
  const variablesStore = createVariablesStore({ pool, inMemory });
  const formsStore = createFormsStore({ pool, inMemory });
  const waitResumeStore = createWaitResumeStore({ pool, inMemory });
  const tagsStore = createTagsStore({ pool, inMemory });
  const queueWorker = createQueueWorker({ maxConcurrency: 4, rateLimitPerMinute: 120 });
  const auditStore = createAuditAndPruneStore({ pool, inMemory });
  const customNodesStore = createCustomNodesStore({ pool, inMemory });
  const eventBus = createFlowEventBus({ maxPerScope: 200 });
  const envStore = createEnvironmentPromotionStore({ pool, inMemory });
  const googleSheets = googleSheetsAdapter || createGoogleSheetsAdapter();
  // G-21: the production external HTTP adapter exists only while
  // FLOWS_EXTERNAL_LIVE_ENABLED=1 (factory returns null otherwise); an
  // injected adapter (tests) always wins. Before G-21 this was never wired,
  // so live external nodes could only dry-run in production.
  const httpAdapter = resolveExternalHttpAdapter({ injected: externalHttpAdapter, env });
  const crmVaultBridge = createCrmAndVaultBridge({ crmWorkflowsAdapter, vaultAdapter });

  const mergedAdapters = {
    ...(spineAdapters || {}),
    triggerCrmWorkflow: spineAdapters?.triggerCrmWorkflow || crmVaultBridge.triggerCrmWorkflow,
    resolveSealedCredential: spineAdapters?.resolveSealedCredential || crmVaultBridge.resolveSealedCredential,
    getAgent: (scope, agentId) => agentStore.getAgent(scope, agentId),
    llmAdapter: llmAdapter || spineAdapters?.llmAdapter || null,
  };

  const idempotencyCache = new Map();

  function readIdempotencyKey(req, scope, action) {
    const raw = req.headers?.['idempotency-key'] || req.headers?.['Idempotency-Key'];
    if (!raw || typeof raw !== 'string') return null;
    return `${scope.workspaceId}:${scope.projectId}:${action}:${raw.trim().slice(0, 128)}`;
  }

  function rememberIdempotency(key, statusCode, payload) {
    if (!key) return;
    if (idempotencyCache.size >= 500) {
      const oldest = idempotencyCache.keys().next().value;
      if (oldest) idempotencyCache.delete(oldest);
    }
    idempotencyCache.set(key, { statusCode, payload });
  }

  async function runAndPersist({ scope, workflow, input, triggerSource, resumeFromNodeName = null, priorRunData = null, approvedResume = false }) {
    const result = await executeWorkflow({
      workflow,
      input,
      scope,
      spineAdapters: mergedAdapters,
      externalHttpAdapter: httpAdapter,
      credentialStore,
      googleSheetsAdapter: googleSheets,
      subWorkflowResolver: (s, childId) => store.getWorkflow(s, childId),
      dataTablesStore,
      variablesStore,
      customNodesStore,
      llmAdapter: mergedAdapters.llmAdapter,
      env,
      resumeFromNodeName,
      priorRunData,
      approvedResume,
    });

    const execution = await store.recordExecution(scope, {
      workflow_id: workflow.id,
      workflow_version: workflow.version_num,
      trigger_source: triggerSource,
      status: result.status,
      mode: result.mode,
      input,
      run_data: result.run_data,
      summary: {
        steps_executed: result.steps_executed,
        paused_at_node_name: result.paused_at_node_name || null,
      },
      error_node_id: result.error_node_id,
      error_message: result.error_message,
      duration_ms: result.duration_ms,
    });

    const createdApprovals = [];
    for (const ap of result.pending_approvals || []) {
      const rec = await store.createApproval(scope, {
        workflow_id: workflow.id,
        execution_id: execution.id,
        node_id: ap.node_id,
        node_name: ap.node_name,
        action_kind: ap.action_kind,
        title: ap.title,
        summary: ap.summary,
        draft_payload: ap.draft_payload,
      });
      createdApprovals.push(rec);
    }

    let waitResume = null;
    if (result.status === 'waiting_webhook' && result.paused_at_node_name) {
      waitResume = await waitResumeStore.issueResumeToken(scope, {
        workflow_id: workflow.id,
        execution_id: execution.id,
        node_name: result.paused_at_node_name,
        ttlSeconds: result.wait_webhook_config?.ttlSeconds || 86400,
      });
    }
    if (result.status === 'failed') {
      queueWorker.recordDlq(scope, {
        workflow_id: workflow.id,
        execution_id: execution.id,
        error_message: result.error_message || 'execution_failed',
        payload: input,
      });
    }
    eventBus.emit(scope, result.status === 'failed' ? 'execution.failed' : 'execution.completed', {
      workflow_id: workflow.id,
      execution_id: execution.id,
      status: result.status,
      duration_ms: result.duration_ms,
    });
    return { execution, result, approvals: createdApprovals, wait_resume: waitResume };
  }

  // Trigger dispatcher (FLOWS_DISPATCHER, default OFF): rankhub_event flows
  // fire from real domain events bridged in src/crm/events.js, and published
  // schedule flows get a durable schedule row. Registered process-wide so
  // the CRM bridge can reach it without importing this plugin. With the flag
  // off the dispatcher exists but every entry point is a no-op, and nothing
  // is registered.
  // Standing Routines (FLOWS_ROUTINES, default off): catalog state for this
  // project — which routines exist, and for flow routines whether the
  // ship-dark draft workflow has been installed yet (install is recorded in
  // the audit log at install time and cross-checked against live workflows).
  const routinesEnabled = isRoutinesEnabled(env);
  const findingsStore = routinesEnabled
    ? createRoutineFindingsStore(pool ? { pool } : { inMemory: true })
    : null;
  async function routineState(scope) {
    // Flag-gated entries (R-102 / FLOWS_RSI_SEO_AEO, default OFF) are hidden
    // unless their own flag is on — in BOTH shells, which share this state.
    const base = listRoutinesForEnv(env);
    if (!routinesEnabled) return base.map((r) => ({ ...r, installed_workflow: null }));
    const installs = await auditStore.listAudit(scope, { action: 'routine.install', limit: 200 }).catch(() => []);
    const workflows = await store.listWorkflows(scope).catch(() => []);
    const byId = new Map(workflows.map((w) => [Number(w.id), w]));
    const out = [];
    for (const r of base) {
      const rec = r.template_key
        ? installs.find((a) => a.details?.template_key === r.template_key && byId.has(Number(a.resource_id)))
        : null;
      const wf = rec ? byId.get(Number(rec.resource_id)) : null;
      const entry = {
        ...r,
        installed_workflow: wf ? { id: wf.id, name: wf.name, status: wf.status } : null,
      };
      if (r.kind === 'scan' && findingsStore) {
        const open = await findingsStore.listFindings(scope, { routineKey: r.key, status: 'open', limit: 500 }).catch(() => []);
        entry.open_findings = open.length;
        entry.findings = open.slice(0, 50);
      }
      out.push(entry);
    }
    return out;
  }
  async function installRoutine(scope, routine) {
    const bp = routine.blueprint;
    const { workflow: created } = await store.createWorkflow(scope, {
      name: bp.name,
      description: bp.description,
      trigger_kind: bp.trigger_kind,
      trigger_event_key: bp.trigger_event_key || null,
      graph: structuredClone(bp.graph),
      status: 'draft',
      external_live_enabled: false,
    });
    await auditStore.recordAudit(scope, {
      action: 'routine.install',
      resource_type: 'workflow',
      resource_id: created.id,
      details: { routine_id: routine.routine_id, template_key: bp.template_key },
    });
    return created;
  }

  const dispatcher = createFlowDispatcher({
    store,
    scheduler,
    queueWorker,
    runWorkflow: runAndPersist,
    eventBus,
    env,
  });
  if (dispatcher.enabled) {
    registerFlowsDispatcher(dispatcher);
    if (!inMemory) {
      // Start the worker-side schedule tick series (deduped per minute; the
      // worker's scheduleJobs pass keeps it alive). Fire-and-forget: a queue
      // hiccup must never fail the mount.
      ensureFlowsScheduleJobs().catch(() => {});
    }
  }

  // 1. ROS / Classic UI page
  app.get('/flows', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const workflows = await store.listWorkflows(scope);
    const pendingApprovals = await store.listPendingApprovals(scope);
    const agents = await agentStore.listAgents(scope);
    const locals = {
      title: 'Flows',
      vm: { head: { title: 'Flows', tabs: [], actions: [] } },
      input: {},
      tool: { id: 'flows', slug: 'flows', title: 'Flows', name: 'Flows', blurb: 'Visual workflow automation', description: 'Visual workflow automation', inputs: [] },
      toolkit: { id: 'ros', key: 'field', title: 'Field', name: 'All Apps' },
      toolPath: (k, s) => (k === 'flows' || s === 'flows' ? '/flows' : `/${k}/${s}`),
      query: req.query || {},
      project: req.project || { id: scope.projectId, name: scope.projectName || 'Active Business', brand_key: scope.brandKey || 'default' },
      auth: req.auth || { userId: scope.userId || null },
      workflows,
      pendingApprovals,
      agents,
      routines: routinesEnabled ? await routineState(scope) : null,
      templates: STARTER_FLOW_TEMPLATES,
      nodeCatalog: listNodeCatalog(),
      externalLiveEnabled: String(env?.FLOWS_EXTERNAL_LIVE_ENABLED ?? '0') === '1',
    };
    if (typeof reply.page === 'function') {
      return reply.page('flows/index.ejs', locals);
    }
    if (typeof reply.view === 'function') {
      return reply.view('flows/index.ejs', { ...locals, icon: () => '' });
    }
    return reply.send({ ok: true, view: 'flows/index.ejs', workflow_count: workflows.length, agent_count: agents.length });
  });

  // 1b. ROS-native Flows page (mobile/app shell): the project's automation
  // list with draft/active status and last run, opening into the full editor.
  // The Classic / App Library tile keeps pointing at /flows; under the ROS
  // full suite the library swaps this page in via NATIVE_CARD_BY_ID.
  app.get('/ros/flows', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const workflows = await store.listWorkflows(scope);
    const pendingApprovals = await store.listPendingApprovals(scope);
    const rows = [];
    for (const wf of workflows) {
      let last = null;
      try {
        const execs = await store.listExecutions(scope, wf.id, 1);
        last = Array.isArray(execs) && execs.length ? execs[0] : null;
      } catch { last = null; }
      rows.push({
        id: wf.id,
        name: wf.name,
        slug: wf.slug,
        description: wf.description || null,
        status: wf.status,
        trigger_kind: wf.trigger_kind,
        trigger_event_key: wf.trigger_event_key || null,
        schedule_cron: wf.schedule_cron || null,
        external_live_enabled: Boolean(wf.external_live_enabled),
        updated_at: wf.updated_at || null,
        last_run: last ? {
          status: last.status,
          trigger_source: last.trigger_source || null,
          mode: last.mode || null,
          created_at: last.created_at || null,
        } : null,
        editor_href: `/flows?project=${scope.projectId}`,
        builder_href: `/ros/flows/build/${wf.id}?project=${scope.projectId}`,
      });
    }
    let projects = [];
    let activeProject = null;
    if (pool && scope.workspaceId) {
      try {
        const [rowsProj] = await pool.query('SELECT id, name, brand_key, hidden FROM projects WHERE workspace_id = ? ORDER BY id', [scope.workspaceId]);
        const allProj = Array.isArray(rowsProj) ? rowsProj : [];
        activeProject = allProj.find((p) => Number(p.id) === Number(scope.projectId)) || null;
        projects = allProj.filter((p) => !Number(p.hidden));
      } catch {
        try {
          const [rowsProj] = await pool.query('SELECT id, name, brand_key FROM projects WHERE workspace_id = ? ORDER BY id', [scope.workspaceId]);
          projects = Array.isArray(rowsProj) ? rowsProj : [];
          activeProject = projects.find((p) => Number(p.id) === Number(scope.projectId)) || null;
        } catch {
          projects = [];
        }
      }
    }
    const resolvedProjectName = scope.projectName || activeProject?.name || null;
    const payload = {
      ok: true,
      shell: 'ros',
      project_id: scope.projectId,
      project_name: resolvedProjectName,
      pending_approvals: pendingApprovals.length,
      external_live_enabled: String(env?.FLOWS_EXTERNAL_LIVE_ENABLED ?? '0') === '1',
      routines: routinesEnabled ? await routineState(scope) : null,
      workflows: rows,
      flash: typeof req.query?.saved === 'string' ? req.query.saved.slice(0, 200) : null, // F1/B16
      flashError: typeof req.query?.error === 'string' ? req.query.error.slice(0, 200) : null, // F1/B16
    };
    if (typeof reply.view === 'function') {
      let shell = {};
      try {
        const { buildRosNativeShellLocals } = await import('../ros/ros-native-shell.js');
        shell = buildRosNativeShellLocals(
          req,
          {
            project: activeProject || { id: scope.projectId, name: resolvedProjectName || 'RankHub', brand_key: scope.brandKey || 'default' },
            projects,
          },
          {
            projectId: scope.projectId,
            classicHref: `/flows?project=${scope.projectId}`,
            backHref: `/ros/office-ai?project=${scope.projectId}`,
            backLabel: 'Office & AI',
          },
        );
      } catch { shell = {}; }
      return reply.view('ros/page-flows.ejs', {
        ...shell,
        ...payload,
        pageTitle: 'Flows',
        projectId: scope.projectId,
        brandKey: shell.brandKey || (scope.brandKey === 'crr' ? 'crr' : 'default'),
      });
    }
    if (typeof reply.page === 'function') {
      return reply.page('ros/page-flows.ejs', { ...payload, pageTitle: 'Flows', projectId: scope.projectId });
    }
    return reply.send(payload);
  });

  // 1c. Visual builder pages (2026-12-15): n8n-style canvas over the SAME
  // stored graph + API as the /flows editor — a pure addition, no new
  // persistence, no flag. Classic gets the full drag canvas; ROS gets the
  // mobile builder (pan/zoom canvas + structured connect/config sheets).
  // Both save through PATCH /api/flows/:id, so a flow built in one shell
  // opens identically in the other.
  app.get('/flows/build/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const locals = {
      title: 'Flow Builder',
      vm: { head: { title: 'Flow Builder', tabs: [], actions: [] } },
      input: {},
      tool: { id: 'flows', slug: 'flows', title: 'Flows', name: 'Flows', blurb: 'Visual workflow automation', description: 'Visual workflow automation', inputs: [] },
      toolkit: { id: 'ros', key: 'field', title: 'Field', name: 'All Apps' },
      toolPath: (k, s) => (k === 'flows' || s === 'flows' ? '/flows' : `/${k}/${s}`),
      query: req.query || {},
      project: req.project || { id: scope.projectId, name: scope.projectName || 'Active Business', brand_key: scope.brandKey || 'default' },
      auth: req.auth || { userId: scope.userId || null },
      workflow: wf,
      nodeCatalog: listNodeCatalog(),
      externalLiveEnabled: String(env?.FLOWS_EXTERNAL_LIVE_ENABLED ?? '0') === '1',
    };
    if (typeof reply.page === 'function') {
      return reply.page('flows/build.ejs', locals);
    }
    if (typeof reply.view === 'function') {
      return reply.view('flows/build.ejs', { ...locals, icon: () => '' });
    }
    return reply.send({ ok: true, view: 'flows/build.ejs', workflow: wf, nodeCatalog: locals.nodeCatalog });
  });

  app.get('/ros/flows/build/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const payload = {
      ok: true,
      shell: 'ros',
      project_id: scope.projectId,
      project_name: scope.projectName || null,
      workflow: wf,
      nodeCatalog: listNodeCatalog(),
      external_live_enabled: String(env?.FLOWS_EXTERNAL_LIVE_ENABLED ?? '0') === '1',
    };
    if (typeof reply.view === 'function') {
      let shell = {};
      try {
        const { buildRosNativeShellLocals } = await import('../ros/ros-native-shell.js');
        shell = buildRosNativeShellLocals(req, { project: { brand_key: scope.brandKey || 'default' } }, {
          projectId: scope.projectId,
          classicHref: `/flows/build/${wf.id}?project=${scope.projectId}`,
          backHref: `/ros/flows?project=${scope.projectId}`,
          backLabel: 'Flows',
        });
      } catch { shell = {}; }
      return reply.view('ros/page-flows-build.ejs', {
        ...shell,
        ...payload,
        pageTitle: 'Flow Builder',
        projectId: scope.projectId,
        brandKey: shell.brandKey || (scope.brandKey === 'crr' ? 'crr' : 'default'),
      });
    }
    if (typeof reply.page === 'function') {
      return reply.page('ros/page-flows-build.ejs', { ...payload, pageTitle: 'Flow Builder', projectId: scope.projectId });
    }
    return reply.send({ ...payload, view: 'ros/page-flows-build.ejs' });
  });

  // 2. Node catalog, starter templates, MCP tool manifest & Command Bar Assistant (n8n 3.6)
  app.get('/api/flows/nodes', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    return reply.send({ ok: true, nodes: listNodeCatalog() });
  });

  app.get('/api/flows/templates', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    return reply.send({ ok: true, templates: STARTER_FLOW_TEMPLATES });
  });

  app.get('/api/flows/mcp-tools', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const workflows = await store.listWorkflows(scope);
    return reply.send({ ok: true, tools: buildMcpToolManifest(workflows) });
  });

  app.post('/api/flows/assistant', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const workflows = await store.listWorkflows(scope);
    const suggestion = handleAssistantCommand({
      prompt: req.body?.prompt || '',
      workflows,
      templates: STARTER_FLOW_TEMPLATES,
      nodeCatalog: listNodeCatalog(),
    });
    return reply.send({ ok: true, assistant: suggestion });
  });

  // 3. Workflow CRUD + Idempotency-Key + Publish/Unpublish + Version Snapshots
  app.get('/api/flows', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const workflows = await store.listWorkflows(scope);
    return reply.send({ ok: true, workflows });
  });

  app.post('/api/flows', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const idemKey = readIdempotencyKey(req, scope, 'create_flow');
    if (idemKey && idempotencyCache.has(idemKey)) {
      const cached = idempotencyCache.get(idemKey);
      return reply.code(cached.statusCode).send({ ...cached.payload, idempotent_replay: true });
    }

    const body = req.body || {};
    let payload = body;

    if (body.template_key) {
      const tpl = getStarterTemplateByKey(body.template_key);
      if (!tpl) {
        return reply.code(404).send({ ok: false, error: 'template_not_found' });
      }
      payload = {
        name: body.name || tpl.name,
        description: tpl.description,
        status: 'draft',
        trigger_kind: tpl.trigger_kind,
        trigger_event_key: tpl.trigger_event_key,
        graph: tpl.graph,
      };
    }

    const created = await store.createWorkflow(scope, payload);
    await versionStore.recordSnapshot(scope, {
      workflow_id: created.workflow.id,
      version_num: created.workflow.version_num,
      graph: created.workflow.graph_json,
      change_summary: body.template_key ? `Created from template ${body.template_key}` : 'Initial draft',
    });

    const resp = {
      ok: true,
      workflow: created.workflow,
      webhook_token_once: created.webhook_token_once,
    };
    rememberIdempotency(idemKey, 201, resp);
    return reply.code(201).send(resp);
  });

  app.get('/api/flows/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    return reply.send({ ok: true, workflow: wf });
  });

  app.patch('/api/flows/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const before = await store.getWorkflow(scope, req.params.id);
    if (!before) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const updated = await store.updateWorkflow(scope, req.params.id, req.body || {});
    if (req.body?.graph !== undefined) {
      const diff = diffWorkflowGraphs(before.graph_json, updated.graph_json);
      await versionStore.recordSnapshot(scope, {
        workflow_id: updated.id,
        version_num: updated.version_num,
        graph: updated.graph_json,
        change_summary: req.body?.change_summary || diff.summary,
      });
    }
    return reply.send({ ok: true, workflow: updated });
  });

  app.post('/api/flows/:id/publish', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const updated = await store.updateWorkflow(scope, req.params.id, { status: 'active' });
    if (!updated) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    await versionStore.recordSnapshot(scope, {
      workflow_id: updated.id,
      version_num: updated.version_num,
      graph: updated.graph_json,
      change_summary: 'Published active version',
    });
    // Dispatcher: a published schedule flow gets its durable schedule row
    // now (no-op while FLOWS_DISPATCHER is off).
    await dispatcher.syncScheduleForWorkflow(scope, updated).catch(() => null);
    return reply.send({ ok: true, workflow: updated });
  });

  app.post('/api/flows/:id/unpublish', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const updated = await store.updateWorkflow(scope, req.params.id, { status: 'paused' });
    if (!updated) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    // Dispatcher: a paused flow's schedule row is disabled (the tick also
    // re-checks status, so this is belt and braces).
    await dispatcher.disableScheduleForWorkflow(scope, updated).catch(() => null);
    return reply.send({ ok: true, workflow: updated });
  });

  app.delete('/api/flows/:id', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const ok = await store.archiveWorkflow(scope, req.params.id);
    if (!ok) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    return reply.send({ ok: true, archived: true });
  });

  // 4. Version History, Structural Diffs & 1-Click Restore (n8n 2.29 / 3.1)
  app.get('/api/flows/:id/versions', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const versions = await versionStore.listVersions(scope, wf.id);
    return reply.send({ ok: true, versions });
  });

  app.get('/api/flows/:id/diff', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const fromVer = Number(req.query?.from || 1);
    const toVer = Number(req.query?.to || wf.version_num);
    const vFrom = await versionStore.getVersion(scope, wf.id, fromVer);
    const vTo = await versionStore.getVersion(scope, wf.id, toVer);
    if (!vFrom || !vTo) return reply.code(404).send({ ok: false, error: 'version_not_found' });
    return reply.send({ ok: true, from: fromVer, to: toVer, diff: diffWorkflowGraphs(vFrom.graph_json, vTo.graph_json) });
  });

  app.post('/api/flows/:id/versions/:versionNum/restore', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const target = await versionStore.getVersion(scope, req.params.id, req.params.versionNum);
    if (!target) return reply.code(404).send({ ok: false, error: 'version_not_found' });
    const updated = await store.updateWorkflow(scope, req.params.id, { graph: target.graph_json });
    await versionStore.recordSnapshot(scope, {
      workflow_id: updated.id,
      version_num: updated.version_num,
      graph: updated.graph_json,
      change_summary: `Restored from v${target.version_num}`,
    });
    return reply.send({ ok: true, workflow: updated, restored_from_version: target.version_num });
  });

  // 5. Durable DB Scheduler (n8n 2.45+ / src/jobs.js integration)
  app.get('/api/flows/schedules', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const schedules = await scheduler.listSchedules(scope);
    return reply.send({ ok: true, schedules });
  });

  app.post('/api/flows/:id/schedule', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    try {
      const sched = await scheduler.upsertSchedule(scope, {
        workflow_id: wf.id,
        cron_expr: req.body?.cron_expr || '@daily',
        timezone: req.body?.timezone || 'America/New_York',
        enabled: req.body?.enabled !== false,
      });
      return reply.send({ ok: true, schedule: sched });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err.message || 'invalid_schedule' });
    }
  });

  app.post('/api/flows/schedules/tick', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const now = req.body?.now_iso ? new Date(req.body.now_iso) : new Date();
    const triggered = await scheduler.tickDueSchedules({
      now,
      onTrigger: async (schedRow) => {
        const rowScope = { workspaceId: schedRow.workspace_id, projectId: schedRow.project_id, userId: null };
        const wf = await store.getWorkflow(rowScope, schedRow.workflow_id);
        if (!wf || wf.status !== 'active') return null;
        return runAndPersist({
          scope: rowScope,
          workflow: wf,
          input: { scheduled_at: now.toISOString(), cron_expr: schedRow.cron_expr },
          triggerSource: 'schedule',
        });
      },
    });
    return reply.send({ ok: true, triggered_count: triggered.length, triggered });
  });

  // 6. Reusable AI Agents (n8n 2.40–3.3 parity: create, publish, archive, restore, run)
  app.get('/api/flows/agents', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const includeArchived = String(req.query?.include_archived || '0') === '1';
    const agents = await agentStore.listAgents(scope, { includeArchived });
    return reply.send({ ok: true, agents });
  });

  app.post('/api/flows/agents', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const agent = await agentStore.createAgent(scope, req.body || {});
    return reply.code(201).send({ ok: true, agent });
  });

  app.post('/api/flows/agents/:agentId/publish', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const agent = await agentStore.setStatus(scope, req.params.agentId, 'active');
    if (!agent) return reply.code(404).send({ ok: false, error: 'agent_not_found' });
    return reply.send({ ok: true, agent });
  });

  app.post('/api/flows/agents/:agentId/archive', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const agent = await agentStore.setStatus(scope, req.params.agentId, 'archived');
    if (!agent) return reply.code(404).send({ ok: false, error: 'agent_not_found' });
    return reply.send({ ok: true, agent });
  });

  app.post('/api/flows/agents/:agentId/restore', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const agent = await agentStore.setStatus(scope, req.params.agentId, 'draft');
    if (!agent) return reply.code(404).send({ ok: false, error: 'agent_not_found' });
    return reply.send({ ok: true, agent });
  });

  app.post('/api/flows/agents/:agentId/run', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const agent = await agentStore.getAgent(scope, req.params.agentId);
    if (!agent) return reply.code(404).send({ ok: false, error: 'agent_not_found' });
    const output = await runFlowAgent({
      agent,
      input: req.body?.input || {},
      scope,
      llmAdapter: mergedAdapters.llmAdapter,
      env,
    });
    return reply.send({ ok: true, result: output });
  });

  // 7. n8n JSON & .n8np Portable Bundle Import/Export
  app.post('/api/flows/import-n8n', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    try {
      const imported = importN8nWorkflowJson(req.body?.workflow ?? req.body);
      const created = await store.createWorkflow(scope, imported);
      await versionStore.recordSnapshot(scope, {
        workflow_id: created.workflow.id,
        version_num: created.workflow.version_num,
        graph: created.workflow.graph_json,
        change_summary: 'Imported from n8n JSON',
      });
      return reply.code(201).send({
        ok: true,
        workflow: created.workflow,
        webhook_token_once: created.webhook_token_once,
        unsupported_nodes: imported.unsupported_nodes,
      });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err.message || 'invalid_n8n_json' });
    }
  });

  app.get('/api/flows/:id/export-n8n', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    return reply.send({ ok: true, n8n_workflow: exportToN8nWorkflowJson(wf) });
  });

  app.get('/api/flows/bundle/export', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const workflows = await store.listWorkflows(scope);
    return reply.send({ ok: true, bundle: exportN8npBundle(workflows, { projectName: scope.projectName || null }) });
  });

  app.post('/api/flows/bundle/import', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    try {
      const items = importN8npBundle(req.body?.bundle ?? req.body);
      const imported = [];
      for (const item of items) {
        const created = await store.createWorkflow(scope, item);
        imported.push({ workflow: created.workflow, unsupported_nodes: item.unsupported_nodes });
      }
      return reply.code(201).send({ ok: true, imported_count: imported.length, imported });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err.message || 'invalid_n8np_bundle' });
    }
  });

  // 8. Execution, Evaluations, History & Replay
  app.post('/api/flows/:id/test-run', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const out = await runAndPersist({
      scope,
      workflow: wf,
      input: req.body?.input ?? {},
      triggerSource: 'test_run',
    });
    return reply.send({
      ok: true,
      execution: out.execution,
      run_data: out.result.run_data,
      approvals: out.approvals,
      wait_resume: out.wait_resume || null,
    });
  });

  app.post('/api/flows/:id/eval-runs', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const evalReport = await runWorkflowEvaluation({
      workflow: wf,
      dataset: req.body?.dataset || [],
      scope,
      spineAdapters: mergedAdapters,
      env,
    });
    return reply.send({ ok: true, evaluation: evalReport });
  });

  app.get('/api/flows/:id/executions', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const executions = await store.listExecutions(scope, req.params.id);
    return reply.send({ ok: true, executions });
  });

  app.get('/api/flows/executions/:execId', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const ex = await store.getExecution(scope, req.params.execId);
    if (!ex) return reply.code(404).send({ ok: false, error: 'execution_not_found' });
    return reply.send({ ok: true, execution: ex });
  });

  app.post('/api/flows/executions/:execId/replay', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const orig = await store.getExecution(scope, req.params.execId);
    if (!orig) return reply.code(404).send({ ok: false, error: 'execution_not_found' });
    const wf = await store.getWorkflow(scope, orig.workflow_id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const origInput = orig.input_json ? JSON.parse(orig.input_json) : {};
    const out = await runAndPersist({
      scope,
      workflow: wf,
      input: origInput,
      triggerSource: 'replay',
    });
    return reply.send({ ok: true, execution: out.execution, approvals: out.approvals });
  });

  // 9. Law 6: 1-Tap Owner Approvals
  app.get('/api/flows/approvals', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const approvals = await store.listPendingApprovals(scope);
    return reply.send({ ok: true, approvals });
  });

  app.post('/api/flows/approvals/:approvalId/decide', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const decision = req.body?.decision === 'approve' ? 'approve' : 'reject';
    const decided = await store.decideApproval(scope, req.params.approvalId, decision, req.body?.note || null);
    if (!decided) return reply.code(404).send({ ok: false, error: 'approval_not_found' });

    let resumedExecution = null;
    if (decision === 'approve') {
      const wf = await store.getWorkflow(scope, decided.workflow_id);
      const priorExec = await store.getExecution(scope, decided.execution_id);
      if (wf && priorExec) {
        const draftPayload = decided.draft_payload_json ? JSON.parse(decided.draft_payload_json) : {};
        const resumeItems = Array.isArray(draftPayload.items) ? draftPayload.items : [draftPayload];
        const priorRunData = priorExec.run_data_json ? JSON.parse(priorExec.run_data_json) : {};
        const out = await runAndPersist({
          scope,
          workflow: wf,
          input: resumeItems,
          triggerSource: 'approval_resume',
          resumeFromNodeName: decided.node_name,
          priorRunData,
          approvedResume: true,
        });
        resumedExecution = out.execution;
      }
    }

    return reply.send({ ok: true, approval: decided, resumed_execution: resumedExecution });
  });

  // 9b. Sealed Credentials Vault (AES-256-GCM, masked preview only)
  app.get('/api/flows/credentials', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const credentials = await credentialStore.listCredentials(scope);
    return reply.send({ ok: true, credentials });
  });

  app.post('/api/flows/credentials', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.credentials.write', reply)) return;
    const created = await credentialStore.createCredential(scope, req.body || {});
    await auditStore.recordAudit(scope, { action: 'credential.seal', resource_type: 'credential', resource_id: created.id, details: { name: created.name } });
    return reply.code(201).send({ ok: true, credential: created });
  });

  app.delete('/api/flows/credentials/:credId', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const revoked = await credentialStore.revokeCredential(scope, req.params.credId);
    if (!revoked) return reply.code(404).send({ ok: false, error: 'credential_not_found' });
    return reply.send({ ok: true, revoked: true });
  });


  // 9c. n8n 3.x Built-in Data Tables (scoped by workspace_id + project_id)
  app.get('/api/flows/tables', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const tables = await dataTablesStore.listTables(scope);
    return reply.send({ ok: true, tables });
  });

  app.post('/api/flows/tables', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const table = await dataTablesStore.createTable(scope, req.body || {});
    return reply.code(201).send({ ok: true, table });
  });

  app.get('/api/flows/tables/:tableKey/rows', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const limit = Number(req.query?.limit || 100);
    let where = {};
    if (req.query?.where) {
      try { where = JSON.parse(req.query.where); } catch { where = {}; }
    }
    const rows = await dataTablesStore.queryRows(scope, req.params.tableKey, { where, limit });
    return reply.send({ ok: true, rows });
  });

  app.post('/api/flows/tables/:tableKey/rows', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const row = await dataTablesStore.upsertRow(scope, req.params.tableKey, req.body || {});
    return reply.code(201).send({ ok: true, row });
  });

  app.delete('/api/flows/tables/:tableKey/rows', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const res = await dataTablesStore.deleteRow(scope, req.params.tableKey, req.body || req.query || {});
    return reply.send({ ok: true, ...res });
  });

  app.get('/api/flows/tables/:tableKey/export.csv', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const csv = await dataTablesStore.exportCsv(scope, req.params.tableKey);
    if (typeof reply.type === 'function') reply.type('text/csv; charset=utf-8');
    if (typeof reply.header === 'function') { reply.header('Cache-Control', 'private, no-store'); reply.header('X-Content-Type-Options', 'nosniff'); }
    return reply.send(csv);
  });

  // 9d. n8n 3.x Scoped Project Variables ($vars)
  app.get('/api/flows/variables', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const variables = await variablesStore.listVariables(scope);
    return reply.send({ ok: true, variables });
  });

  app.post('/api/flows/variables', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const variable = await variablesStore.setVariable(scope, req.body || {});
    return reply.code(201).send({ ok: true, variable });
  });

  app.delete('/api/flows/variables/:varKey', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const res = await variablesStore.deleteVariable(scope, req.params.varKey);
    return reply.send({ ok: true, ...res });
  });

  // 9e. n8n 3.x Execution Insights & Analytics
  app.get('/api/flows/insights', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const workflows = await store.listWorkflows(scope);
    const allExecs = [];
    for (const wf of workflows) {
      const exList = await store.listExecutions(scope, wf.id, 100);
      allExecs.push(...exList);
    }
    const approvals = await store.listPendingApprovals(scope);
    const insights = computeFlowInsights({ executions: allExecs, approvals });
    return reply.send({ ok: true, insights });
  });

  // 9f. n8n 3.x Hosted Form Triggers (Admin + Public Strict-CSP Endpoints)
  app.get('/api/flows/forms', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const forms = await formsStore.listForms(scope);
    return reply.send({ ok: true, forms });
  });

  app.post('/api/flows/forms', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const form = await formsStore.upsertForm(scope, req.body || {});
    return reply.code(201).send({ ok: true, form });
  });

  app.get('/forms/flows/:workspaceId/:projectId/:slug', async (req, reply) => {
    const fScope = { workspaceId: Number(req.params.workspaceId), projectId: Number(req.params.projectId) };
    const form = await formsStore.getFormBySlug(fScope, req.params.slug);
    if (!form || form.status !== 'active') {
      return reply.code(404).send({ ok: false, error: 'form_not_found_or_inactive' });
    }
    const html = renderHostedFormHtml(form, {
      actionUrl: '/forms/flows/' + fScope.workspaceId + '/' + fScope.projectId + '/' + form.form_slug,
    });
    if (typeof reply.type === 'function') reply.type('text/html; charset=utf-8');
    return reply.send(html);
  });

  app.post('/forms/flows/:workspaceId/:projectId/:slug', async (req, reply) => {
    const fScope = { workspaceId: Number(req.params.workspaceId), projectId: Number(req.params.projectId), userId: null };
    const form = await formsStore.getFormBySlug(fScope, req.params.slug);
    if (!form || form.status !== 'active') {
      return reply.code(404).send({ ok: false, error: 'form_not_found_or_inactive' });
    }
    const validation = validateFormSubmission(form.fields || [], req.body || {});
    if (!validation.valid) {
      return reply.code(400).send({ ok: false, error: 'validation_failed', errors: validation.errors });
    }
    const wf = await store.getWorkflow(fScope, form.workflow_id);
    if (!wf) {
      return reply.code(404).send({ ok: false, error: 'linked_workflow_not_found' });
    }
    const out = await runAndPersist({
      scope: fScope,
      workflow: wf,
      input: { form_slug: form.form_slug, submitted_at: new Date().toISOString(), ...validation.data },
      triggerSource: 'form_trigger',
    });
    return reply.code(201).send({
      ok: true,
      execution_id: out.execution.id,
      status: out.execution.status,
      success_message: form.success_message,
    });
  });


  // 9g. Workflow Tags & Filtering
  app.get('/api/flows/tags', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const tags = await tagsStore.listTags(scope);
    return reply.send({ ok: true, tags });
  });

  app.post('/api/flows/tags', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const tag = await tagsStore.createTag(scope, req.body || {});
    return reply.code(201).send({ ok: true, tag });
  });

  app.delete('/api/flows/tags/:tagId', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const res = await tagsStore.deleteTag(scope, req.params.tagId);
    return reply.send({ ok: true, ...res });
  });

  app.get('/api/flows/:id/tags', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const tags = await tagsStore.listWorkflowTags(scope, req.params.id);
    return reply.send({ ok: true, tags });
  });

  app.post('/api/flows/:id/tags', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const ok = await tagsStore.assignTag(scope, req.params.id, req.body?.tag_id);
    if (!ok) return reply.code(404).send({ ok: false, error: 'tag_not_found' });
    return reply.code(201).send({ ok: true });
  });

  // 9h. Queue Mode Worker Stats & Dead-Letter Queue (DLQ) 1-Click Replay
  app.get('/api/flows/dlq', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    return reply.send({
      ok: true,
      stats: queueWorker.getStats(),
      items: queueWorker.listDlq(scope),
    });
  });

  app.post('/api/flows/dlq/:dlqId/replay', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const replayed = await queueWorker.replayDlqItem(scope, req.params.dlqId, async (rec) => {
      const wf = await store.getWorkflow(scope, rec.workflow_id);
      if (!wf) throw new Error('workflow_not_found');
      return runAndPersist({ scope, workflow: wf, input: rec.payload, triggerSource: 'dlq_replay' });
    });
    if (!replayed) return reply.code(404).send({ ok: false, error: 'dlq_item_not_found' });
    return reply.send({ ok: true, dlq_item: replayed.dlq_item, execution: replayed.result.execution });
  });

  // 9i. Public One-Time Wait-for-Webhook Resume Endpoint
  app.post('/webhooks/flows/resume/:resumeToken', async (req, reply) => {
    const rec = await waitResumeStore.consumeResumeToken(req.params.resumeToken);
    if (!rec) return reply.code(404).send({ ok: false, error: 'resume_token_invalid_or_expired' });
    const wfScope = { workspaceId: rec.workspace_id, projectId: rec.project_id, userId: null };
    const wf = await store.getWorkflow(wfScope, rec.workflow_id);
    const priorExec = await store.getExecution(wfScope, rec.execution_id);
    if (!wf || !priorExec) return reply.code(404).send({ ok: false, error: 'execution_not_found' });
    const priorRunData = priorExec.run_data_json ? JSON.parse(priorExec.run_data_json) : {};
    const out = await runAndPersist({
      scope: wfScope,
      workflow: wf,
      input: req.body ?? {},
      triggerSource: 'wait_webhook_resume',
      resumeFromNodeName: rec.node_name,
      priorRunData,
      approvedResume: true,
    });
    return reply.send({ ok: true, execution_id: out.execution.id, status: out.execution.status });
  });


  // 9j. Immutable Audit Log & Execution Retention Pruner (RBAC gated)
  app.get('/api/flows/audit', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.audit.read', reply)) return;
    const entries = await auditStore.listAudit(scope, { action: req.query?.action || null, limit: Number(req.query?.limit || 100) });
    return reply.send({ ok: true, entries });
  });

  app.post('/api/flows/executions/prune', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.prune', reply)) return;
    const workflows = await store.listWorkflows(scope);
    const allExecs = [];
    for (const wf of workflows) {
      const list = await store.listExecutions(scope, wf.id, 500);
      allExecs.push(...list);
    }
    const report = auditStore.pruneExecutionList(allExecs, {
      maxAgeDays: Number(req.body?.max_age_days ?? 30),
      keepMinPerWorkflow: Number(req.body?.keep_min_per_workflow ?? 5),
    });
    await auditStore.recordAudit(scope, { action: 'executions.prune', resource_type: 'execution', details: { pruned_count: report.pruned_count } });
    return reply.send({ ok: true, ...report });
  });

  // 9k. Sandboxed Declarative Custom / Community Node SDK
  app.get('/api/flows/custom-nodes', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const custom_nodes = await customNodesStore.listCustomNodes(scope);
    return reply.send({ ok: true, custom_nodes });
  });

  app.post('/api/flows/custom-nodes', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.custom_nodes.write', reply)) return;
    try {
      const created = await customNodesStore.registerCustomNode(scope, req.body || {});
      await auditStore.recordAudit(scope, { action: 'custom_node.register', resource_type: 'custom_node', resource_id: created.node_type });
      return reply.code(201).send({ ok: true, custom_node: created });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err.message, validation_errors: err.validationErrors || [] });
    }
  });

  app.delete('/api/flows/custom-nodes/:nodeType', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.custom_nodes.write', reply)) return;
    const res = await customNodesStore.deleteCustomNode(scope, req.params.nodeType);
    return reply.send({ ok: true, ...res });
  });

  // 9l. Static Workflow Graph Linter & Production Safety Analyzer
  app.post('/api/flows/lint', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const customList = await customNodesStore.listCustomNodes(scope);
    const report = lintWorkflowGraph(req.body?.graph || req.body, { customNodeTypes: customList.map((c) => c.node_type) });
    return reply.send({ ok: true, lint: report });
  });

  app.post('/api/flows/:id/lint', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const customList = await customNodesStore.listCustomNodes(scope);
    const report = lintWorkflowGraph(wf.graph_json || wf.graph, { customNodeTypes: customList.map((c) => c.node_type) });
    return reply.send({ ok: true, lint: report });
  });

  // 9m. Real-Time Scoped Execution Event Feed
  app.get('/api/flows/events/recent', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const events = eventBus.listRecent(scope, Number(req.query?.limit || 50));
    return reply.send({ ok: true, events });
  });


  // 9n. OpenAPI 3.1 Specification Endpoint
  app.get('/api/flows/openapi.json', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    return reply.send(buildRankHubFlowsOpenApiSpec({ nodeCount: listNodeCatalog().length, routeCount: 88 }));
  });

  // 9o. Multi-Environment Promotion (dev -> staging -> prod) & 1-Click Rollback
  app.get('/api/flows/:id/releases', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const releases = await envStore.listReleases(scope, req.params.id, req.query?.environment || null);
    return reply.send({ ok: true, releases });
  });

  app.post('/api/flows/:id/promote', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.publish', reply)) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const customList = await customNodesStore.listCustomNodes(scope);
    try {
      const release = await envStore.promoteWorkflow(scope, {
        workflow: wf,
        environment: req.body?.environment || 'staging',
        release_notes: req.body?.release_notes || '',
        customNodeTypes: customList.map((c) => c.node_type),
      });
      await auditStore.recordAudit(scope, { action: 'workflow.promote', resource_type: 'workflow', resource_id: wf.id, details: { environment: release.environment, release_num: release.release_num } });
      return reply.code(201).send({ ok: true, release });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err.message, lint: err.lint || null });
    }
  });

  app.post('/api/flows/:id/releases/:releaseId/rollback', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.publish', reply)) return;
    const rel = await envStore.getReleaseById(scope, req.params.id, req.params.releaseId);
    if (!rel) return reply.code(404).send({ ok: false, error: 'release_not_found' });
    const updated = await store.updateWorkflow(scope, req.params.id, { graph: JSON.parse(rel.graph_json) });
    await auditStore.recordAudit(scope, { action: 'workflow.rollback', resource_type: 'workflow', resource_id: req.params.id, details: { release_id: rel.id, environment: rel.environment } });
    return reply.send({ ok: true, workflow: updated, rolled_back_to: rel });
  });

  // 9p. Execution Trace Diff Comparator
  app.get('/api/flows/:id/executions/diff', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const execA = await store.getExecution(scope, req.query?.a);
    const execB = await store.getExecution(scope, req.query?.b);
    if (!execA || !execB) return reply.code(404).send({ ok: false, error: 'execution_not_found' });
    return reply.send({ ok: true, diff: diffExecutions(execA, execB) });
  });

  // 9q. Wave 14: Execution Replay-from-Node (Time-Travel Partial Re-Run)
  app.post('/api/flows/:id/executions/:execId/replay-from-node', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.write', reply)) return;
    const wf = await store.getWorkflow(scope, req.params.id);
    if (!wf) return reply.code(404).send({ ok: false, error: 'workflow_not_found' });
    const prior = await store.getExecution(scope, req.params.execId);
    if (!prior) return reply.code(404).send({ ok: false, error: 'execution_not_found' });
    try {
      const replay = await replayExecutionFromNode({
        workflow: wf,
        priorExecution: prior,
        targetNodeName: req.body?.target_node || req.body?.targetNodeName,
        overrideInput: req.body?.override_input ?? null,
        scope,
        spineAdapters,
        externalHttpAdapter: httpAdapter,
        googleSheetsAdapter: googleSheets,
        dataTablesStore,
        variablesStore,
        customNodesStore,
        llmAdapter,
        env,
      });
      await auditStore.recordAudit(scope, {
        action: 'execution.replay_from_node',
        resource_type: 'execution',
        resource_id: prior.id,
        details: { workflow_id: wf.id, target_node: replay.replayed_from },
      });
      return reply.code(200).send({ ok: true, replay });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err.message });
    }
  });

  // 9r. Wave 14: Secrets-Safe Project Snapshot Export & Dry-Run/Apply Restore
  app.get('/api/flows/backup/export', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.read', reply)) return;
    const snapshot = await exportProjectSnapshot({
      scope,
      store,
      variablesStore,
      tagsStore,
      dataTablesStore,
      customNodesStore,
      formsStore,
    });
    return reply.send({ ok: true, snapshot });
  });

  app.post('/api/flows/backup/restore', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.publish', reply)) return;
    try {
      const plan = await restoreProjectSnapshot({
        scope,
        snapshot: req.body?.snapshot || req.body,
        dryRun: req.body?.dry_run !== false,
        conflictStrategy: req.body?.conflict_strategy || 'skip',
        store,
        variablesStore,
        tagsStore,
        dataTablesStore,
        customNodesStore,
      });
      await auditStore.recordAudit(scope, {
        action: plan.dry_run ? 'backup.restore_dry_run' : 'backup.restore_apply',
        resource_type: 'project',
        resource_id: String(scope.projectId),
        details: { created_workflows: plan.workflows.created.length },
      });
      return reply.code(200).send({ ok: true, plan });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err.message });
    }
  });

  // 9s. Wave 14: Prometheus-Compatible Metrics Exposition
  app.get('/api/flows/metrics', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const workflows = await store.listWorkflows(scope);
    const executions = [];
    for (const wf of workflows) {
      const exList = await store.listExecutions(scope, wf.id, 100);
      executions.push(...exList);
    }
    const approvals = await store.listPendingApprovals(scope);
    const dlqEntries = await queueWorker.listDlq(scope);
    const text = renderPrometheusMetrics({
      workflows,
      executions,
      approvals,
      dlqEntries,
      queueStats: queueWorker.getStats ? queueWorker.getStats() : { active: 0, maxConcurrency: 4 },
      eventCount: eventBus.listRecent(scope, 200).length,
    });
    if (typeof reply.type === 'function') reply.type('text/plain; version=0.0.4; charset=utf-8');
    return reply.send(text);
  });

  // 9t. Wave 14: 12-Blueprint Marketplace Search & 1-Click Ship-Dark Install
  app.get('/api/flows/marketplace', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const blueprints = searchMarketplace({
      q: req.query?.q || '',
      trade_pack: req.query?.trade_pack || '',
      trigger_kind: req.query?.trigger_kind || '',
    });
    return reply.send({ ok: true, total: blueprints.length, blueprints });
  });

  app.post('/api/flows/marketplace/:templateKey/install', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!requireFlowPermission(scope, 'flows.write', reply)) return;
    const bp = getMarketplaceBlueprint(req.params.templateKey);
    if (!bp) return reply.code(404).send({ ok: false, error: 'marketplace_blueprint_not_found' });
    const { workflow: created, webhook_token_once } = await store.createWorkflow(scope, {
      name: req.body?.name || bp.name,
      description: bp.description,
      trigger_kind: bp.trigger_kind,
      trigger_event_key: bp.trigger_event_key || null,
      graph: structuredClone(bp.graph),
      status: 'draft',
      external_live_enabled: false,
    });
    await auditStore.recordAudit(scope, {
      action: 'marketplace.install',
      resource_type: 'workflow',
      resource_id: created.id,
      details: { template_key: bp.template_key },
    });
    return reply.code(201).send({ ok: true, workflow: created, webhook_token_once, template_key: bp.template_key });
  });

  // 9b. Standing Routines (FLOWS_ROUTINES, default off — 404s while off)
  app.get('/api/flows/routines', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!routinesEnabled) return reply.code(404).send({ ok: false, error: 'routines_disabled' });
    return reply.send({ ok: true, routines: await routineState(scope) });
  });

  app.post('/api/flows/routines/:key/install', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!routinesEnabled) return reply.code(404).send({ ok: false, error: 'routines_disabled' });
    if (!requireFlowPermission(scope, 'flows.write', reply)) return;
    const routine = getRoutine(req.params.key);
    if (!routine) return reply.code(404).send({ ok: false, error: 'routine_not_found' });
    if (routine.kind !== 'flow' || !routine.blueprint) {
      return reply.code(409).send({ ok: false, error: 'routine_not_installable_as_flow' });
    }
    const state = await routineState(scope);
    const existing = state.find((r) => r.routine_id === routine.routine_id)?.installed_workflow;
    if (existing) return reply.code(200).send({ ok: true, workflow: existing, already_installed: true });
    const created = await installRoutine(scope, routine);
    return reply.code(201).send({ ok: true, workflow: created, routine_id: routine.routine_id });
  });

  app.post('/api/flows/routines/:key/run', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    if (!routinesEnabled) return reply.code(404).send({ ok: false, error: 'routines_disabled' });
    if (!requireFlowPermission(scope, 'flows.write', reply)) return;
    const routine = getRoutine(req.params.key);
    if (!routine) return reply.code(404).send({ ok: false, error: 'routine_not_found' });
    if (routine.flag === RSI_FLAG && !isRsiSeoAeoEnabled(env)) return reply.code(404).send({ ok: false, error: 'routine_not_found' });
    if (routine.kind !== 'scan') return reply.code(409).send({ ok: false, error: 'routine_not_a_scan' });
    if (!pool) return reply.code(400).send({ ok: false, error: 'routine_scan_requires_db' });
    const summary = await runRoutineScan(pool, scope, routine.key, {});
    await auditStore.recordAudit(scope, {
      action: 'routine.run',
      resource_type: 'routine',
      resource_id: routine.key,
      details: { routine_id: routine.routine_id, recorded: summary.recorded, resolved: summary.resolved },
    });
    return reply.send({ ok: true, routine_id: routine.routine_id, ...summary });
  });

  // ROS shell scan run (form POST from the ROS Flows page; redirects back WITH the result —
  // F1/B16: a silent redirect read as "nothing happened" even when the sweep ran).
  app.post('/ros/flows/routines/:key/run', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const back = `/ros/flows?project=${scope.projectId}`;
    const withMsg = (kind, msg) => `${back}&${kind}=${encodeURIComponent(msg)}`;
    if (!routinesEnabled || !pool) return reply.redirect(withMsg('error', 'Sweeps are not available for this business right now.'));
    if (!requireFlowPermission(scope, 'flows.write', reply)) return;
    const routine = getRoutine(req.params.key);
    if (!routine || routine.kind !== 'scan' || (routine.flag === RSI_FLAG && !isRsiSeoAeoEnabled(env))) return reply.redirect(withMsg('error', 'That routine cannot be run as a sweep.'));
    try {
      const summary = await runRoutineScan(pool, scope, routine.key, {});
      return reply.redirect(withMsg('saved', `Sweep finished: ${summary.recorded ?? 0} findings recorded, ${summary.resolved ?? 0} resolved.`));
    } catch {
      return reply.redirect(withMsg('error', 'The sweep could not finish. Try again in a moment.'));
    }
  });

  // ROS shell install (form POST from the ROS Flows page; redirects back).
  app.post('/ros/flows/routines/:key/install', async (req, reply) => {
    const scope = requireScope(req, reply, getScope);
    if (!scope) return;
    const back = `/ros/flows?project=${scope.projectId}`;
    if (!routinesEnabled) return reply.redirect(back);
    if (!requireFlowPermission(scope, 'flows.write', reply)) return;
    const routine = getRoutine(req.params.key);
    if (routine && routine.kind === 'flow' && routine.blueprint) {
      const state = await routineState(scope);
      if (!state.find((r) => r.routine_id === routine.routine_id)?.installed_workflow) {
        await installRoutine(scope, routine);
      }
    }
    return reply.redirect(back);
  });

  // 10. Public Signed Inbound Webhook Trigger
  app.post('/webhooks/flows/:token', async (req, reply) => {
    const wf = await store.findWorkflowByWebhookToken(req.params.token);
    if (!wf) {
      return reply.code(404).send({ ok: false, error: 'webhook_not_found_or_inactive' });
    }
    const wfScope = {
      workspaceId: wf.workspace_id,
      projectId: wf.project_id,
      userId: null,
    };
    const out = await runAndPersist({
      scope: wfScope,
      workflow: wf,
      input: req.body ?? {},
      triggerSource: 'webhook',
    });
    if (out.result?.webhook_response) {
      const wr = out.result.webhook_response;
      return reply.code(Number(wr.status || 200)).send(wr.body ?? { ok: true });
    }
    return reply.code(202).send({
      ok: true,
      execution_id: out.execution.id,
      status: out.execution.status,
      mode: out.execution.mode,
    });
  });

  return { mounted: true, routeCount: 88, scheduler, credentialStore, dataTablesStore, variablesStore, formsStore, waitResumeStore, tagsStore, queueWorker, auditStore, customNodesStore, eventBus, envStore, dispatcher };
}
