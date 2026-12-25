/**
 * Pack C — Single Fastify Route Mounter
 *
 * Mount contract:
 *   mountPackC(app, { getScope, store, env })
 *
 * Enforces:
 *   - 401 when unauthenticated
 *   - 404 on cross-workspace access
 *   - Baseline-before-build on all AI SEO writes
 *   - Mandatory real source_label on all stats/records
 *   - Dark flags (IndexNow push OFF, GBP AI publish OFF)
 *
 * Store surface (async; the in-memory factory below and the MariaDB store in
 * pack-c-store.js implement the same operations):
 *   insertBaseline(row) / findBaseline(workspaceId, projectId, id)
 *   insertFanout(row) / insertGbpAudit(row) / insertMention(row)
 *   insertEntityHome(row) / insertIndexNow(row) / insertOptimizerItem(row)
 * Insert methods return the row with its assigned id.
 */

import * as engine from './pack-c-ai-seo-engine.js';

function createInMemoryPackCStore() {
  let nextId = 1;
  const baselines = [];
  const fanoutMaps = [];
  const gbpAudits = [];
  const mentions = [];
  const entityHomes = [];
  const indexNowQueue = [];
  const optimizerQueue = [];
  const insert = (arr) => async (row) => {
    const stored = { id: nextId++, ...row };
    arr.push(stored);
    return stored;
  };
  return {
    insertBaseline: insert(baselines),
    insertFanout: insert(fanoutMaps),
    insertGbpAudit: insert(gbpAudits),
    insertMention: insert(mentions),
    insertEntityHome: insert(entityHomes),
    insertIndexNow: insert(indexNowQueue),
    insertOptimizerItem: insert(optimizerQueue),
    async findBaseline(workspaceId, projectId, id) {
      return baselines.find(
        (b) => b.id === Number(id) && b.workspaceId === workspaceId && b.projectId === projectId
      ) || null;
    }
  };
}

function requireScope(getScope, req, reply) {
  const scope = typeof getScope === 'function' ? getScope(req) : null;
  if (!scope || !scope.workspaceId || !scope.projectId) {
    reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  return scope;
}

async function verifyBaselineInScope(store, scope, baselineId) {
  return store.findBaseline(scope.workspaceId, scope.projectId, baselineId);
}

function mountPackC(app, { getScope, store = createInMemoryPackCStore(), env = process.env } = {}) {
  app.post('/api/pack-c/baselines', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    try {
      const sourceLabel = engine.assertRealSource(body.sourceLabel);
      if (!engine.AI_SEO_CATEGORIES.includes(body.categorySlug)) {
        return reply.code(400).send({ error: 'invalid_ai_seo_category' });
      }
      const row = await store.insertBaseline({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        categorySlug: body.categorySlug,
        ideaCode: body.ideaCode || null,
        metricName: String(body.metricName || 'baseline_metric'),
        metricValue: body.metricValue != null ? Number(body.metricValue) : null,
        sourceLabel
      });
      reply.code(201).send({ ok: true, baseline: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.get('/api/pack-c/baselines/:id', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const baseline = await verifyBaselineInScope(store, scope, req.params.id);
    if (!baseline) return reply.code(404).send({ error: 'not_found' });
    reply.send({ ok: true, baseline });
  });

  app.post('/api/pack-c/fanout', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const baseline = await verifyBaselineInScope(store, scope, body.baselineId);
    if (!baseline) return reply.code(400).send({ error: 'baseline_required_before_build' });
    try {
      const built = engine.buildQueryFanoutMap(body);
      const row = await store.insertFanout({ workspaceId: scope.workspaceId, projectId: scope.projectId, ...built });
      reply.code(201).send({ ok: true, fanout: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/pack-c/gbp-ai/audit', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const baseline = await verifyBaselineInScope(store, scope, body.baselineId);
    if (!baseline) return reply.code(400).send({ error: 'baseline_required_before_build' });
    try {
      const audit = engine.auditGbpAsAiSource(body);
      const row = await store.insertGbpAudit({ workspaceId: scope.workspaceId, projectId: scope.projectId, ...audit });
      reply.code(201).send({
        ok: true,
        audit: row,
        publishFlagEnabled: engine.isPackCFlagEnabled('PACK_C_GBP_AI_PUBLISH', env)
      });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/pack-c/mentions', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const baseline = await verifyBaselineInScope(store, scope, body.baselineId);
    if (!baseline) return reply.code(400).send({ error: 'baseline_required_before_build' });
    try {
      const mention = engine.buildMentionRecord(body);
      const row = await store.insertMention({ workspaceId: scope.workspaceId, projectId: scope.projectId, ...mention });
      reply.code(201).send({ ok: true, mention: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/pack-c/entity-home', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const baseline = await verifyBaselineInScope(store, scope, body.baselineId);
    if (!baseline) return reply.code(400).send({ error: 'baseline_required_before_build' });
    try {
      const entity = engine.buildEntityHomeBase(body);
      const row = await store.insertEntityHome({ workspaceId: scope.workspaceId, projectId: scope.projectId, ...entity });
      reply.code(201).send({ ok: true, entity: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/pack-c/indexnow/queue', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    try {
      const queued = engine.queueIndexNowUrl({ ...(req.body || {}), env });
      const row = await store.insertIndexNow({ workspaceId: scope.workspaceId, projectId: scope.projectId, ...queued });
      reply.code(201).send({ ok: true, queued: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.post('/api/pack-c/optimizer-v2', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const body = req.body || {};
    const baseline = await verifyBaselineInScope(store, scope, body.baselineId);
    if (!baseline) return reply.code(400).send({ error: 'baseline_required_before_build' });
    try {
      const item = engine.buildOptimizerQueueItem(body);
      const row = await store.insertOptimizerItem({ workspaceId: scope.workspaceId, projectId: scope.projectId, ...item });
      reply.code(201).send({ ok: true, item: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  return { store };
}

export { mountPackC, createInMemoryPackCStore };
