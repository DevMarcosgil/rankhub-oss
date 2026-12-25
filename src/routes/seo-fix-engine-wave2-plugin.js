/**
 * Fastify Route Plugin for RankHub SEO Fix Engine Wave 2.
 *
 * Mounts additive endpoints under /api/seo/fix-engine/v2/* without modifying
 * existing v1 routes in src/routes/seo-fix-engine-plugin.js.
 *
 * Scope resolution supports auth.user (currentUser wrapper), req.user, req.query, and req.body.
 * Returns HTTP 400 { error: 'project_required' } whenever project_id or workspace_id is missing.
 */
import { getAdapter, listAdapters } from '../seo/adapters/index.js';
import { buildLlmsTxt, buildServiceCityDraft } from '../seo/geo-factory.js';
import { buildJobFlywheelPack } from '../seo/job-flywheel.js';
import { verifyLiveTargets } from '../seo/live-verifier.js';
import { createSeoFixEngineMcpHandler, SEO_FIX_ENGINE_MCP_TOOLS } from '../seo/fix-engine-mcp.js';
import { createSeoFixEngineWave2Store } from '../seo/fix-engine-wave2-store.js';
import { runOneButtonSeoFix } from '../seo/one-button-runner.js';
import { buildStaticApplyBundle } from '../seo/indexing-and-export.js';

export function resolveRequestScope(req) {
  const authUser = req?.auth?.user || req?.user || {};
  const workspaceId = Number(
    req?.body?.workspace_id ?? req?.query?.workspace_id ?? authUser.workspace_id ?? authUser.workspaceId ?? 0,
  );
  const projectId = Number(
    req?.body?.project_id ?? req?.query?.project_id ?? authUser.project_id ?? authUser.projectId ?? 0,
  );
  return { workspace_id: workspaceId, project_id: projectId };
}

export async function seoFixEngineWave2Plugin(fastify, opts = {}) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const env = opts.env || process.env;
  const db = opts.db || fastify.db || null;
  const store = opts.store || (db ? createSeoFixEngineWave2Store(db) : null);
  const mcp = createSeoFixEngineMcpHandler({ fetchImpl, env, store });

  function requireScope(req, reply) {
    const scope = resolveRequestScope(req);
    if (!scope.workspace_id || !scope.project_id) {
      reply.code(400).send({ error: 'project_required' });
      return null;
    }
    return scope;
  }

  fastify.get('/api/seo/fix-engine/v2/status', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return {
      ok: true,
      ...scope,
      wp_push_enabled: String(env?.SEO_WP_PUSH_ENABLED ?? '0') === '1',
      indexnow_enabled: String(env?.SEO_INDEXNOW_ENABLED ?? '0') === '1',
      store_connected: Boolean(store),
      adapters: listAdapters(),
      mcp_tools: SEO_FIX_ENGINE_MCP_TOOLS.map((t) => t.name),
    };
  });

  fastify.post('/api/seo/fix-engine/v2/one-button', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    try {
      return await runOneButtonSeoFix({ ...(req.body || {}), ...scope }, { fetchImpl, env, store });
    } catch (err) {
      return reply.code(err.statusCode || 400).send({ error: err.message });
    }
  });

  fastify.get('/api/seo/fix-engine/v2/connections', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (!store) return reply.code(503).send({ error: 'store_not_configured' });
    const connection = await store.getSiteConnection({
      ...scope,
      adapter_type: req.query?.adapter_type || 'wordpress_rest',
    });
    return { ok: true, ...scope, connection };
  });

  fastify.post('/api/seo/fix-engine/v2/connections', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (!store) return reply.code(503).send({ error: 'store_not_configured' });
    try {
      const connection = await store.upsertSiteConnection({ ...(req.body || {}), ...scope });
      return { ok: true, ...scope, connection };
    } catch (err) {
      return reply.code(err.statusCode || 400).send({ error: err.message });
    }
  });

  fastify.post('/api/seo/fix-engine/v2/connections/test', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const adapterType = req.body?.adapter_type || 'wordpress_rest';
    const adapter = getAdapter(adapterType, { fetchImpl, env });
    const result = await adapter.testConnection(req.body?.connection || {});
    if (store) {
      await store.recordConnectionTest({ ...scope, adapter_type: adapterType, ok: result.ok, error: result.error });
    }
    return { ...scope, ...result };
  });

  fastify.post('/api/seo/fix-engine/v2/geo/llms-txt', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const llmsTxt = buildLlmsTxt(req.body || {});
    return { ok: true, ...scope, llms_txt: llmsTxt };
  });

  fastify.post('/api/seo/fix-engine/v2/geo/service-city', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const draft = buildServiceCityDraft(req.body || {});
    return { ok: true, ...scope, draft };
  });

  fastify.post('/api/seo/fix-engine/v2/flywheel/from-job', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    try {
      const pack = buildJobFlywheelPack({
        ...scope,
        job: req.body?.job || {},
        photos: req.body?.photos || [],
        brand: req.body?.brand || {},
      });
      if (store) await store.saveJobFlywheelPack(pack);
      return { ok: true, pack };
    } catch (err) {
      return reply.code(400).send({ error: err.message });
    }
  });

  fastify.get('/api/seo/fix-engine/v2/flywheel/drafts', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (!store) return reply.code(503).send({ error: 'store_not_configured' });
    const drafts = await store.listJobFlywheelDrafts({
      ...scope,
      status: req.query?.status || null,
      limit: req.query?.limit || 50,
    });
    return { ok: true, ...scope, drafts };
  });

  fastify.post('/api/seo/fix-engine/v2/flywheel/drafts/:id/approve', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (!store) return reply.code(503).send({ error: 'store_not_configured' });
    try {
      const approved = await store.approveFlywheelDraft({
        ...scope,
        draft_id: req.params?.id,
        approved_by: req.auth?.user?.id || req.user?.id || null,
      });
      return { ...scope, ...approved };
    } catch (err) {
      return reply.code(err.statusCode || 400).send({ error: err.message });
    }
  });

  fastify.post('/api/seo/fix-engine/v2/export-bundle', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const bundle = buildStaticApplyBundle(req.body || {});
    return { ok: true, ...scope, bundle };
  });

  fastify.post('/api/seo/fix-engine/v2/verify', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const targets = Array.isArray(req.body?.targets) ? req.body.targets : [];
    const verification = await verifyLiveTargets(targets, { fetchImpl });
    if (store) {
      for (const r of verification.results) {
        await store.saveVerificationRun({
          ...scope,
          plan_id: req.body?.plan_id || null,
          target_url: r.url,
          overall_status: r.ok ? 'pass' : 'fail',
          passed_count: r.passed_count,
          failed_count: r.failed_count,
          checks: r.checks,
          triggered_by: req.body?.triggered_by || 'human',
        });
      }
    }
    return { ok: true, ...scope, verification };
  });

  fastify.get('/api/seo/fix-engine/v2/verifications', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (!store) return reply.code(503).send({ error: 'store_not_configured' });
    const runs = await store.listVerificationRuns({ ...scope, limit: req.query?.limit || 25 });
    return { ok: true, ...scope, runs };
  });

  fastify.post('/api/seo/fix-engine/v2/mcp', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const tool = String(req.body?.tool || '');
    const args = { ...(req.body?.arguments || {}), ...scope };
    try {
      return await mcp.invoke(tool, args);
    } catch (err) {
      return reply.code(err.statusCode || 400).send({ error: err.message });
    }
  });
}

export default seoFixEngineWave2Plugin;
