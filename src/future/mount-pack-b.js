/**
 * Pack B — Single Fastify Route Mounter
 *
 * Mount contract:
 *   mountPackB(app, { getScope, store, env })
 *   store = async method surface (addRegisterItem, addFirecrawlJob,
 *   findFirecrawlJob, addBluebeamSet, addChecklist, addSemrushAudit,
 *   addExtension). Production passes the MariaDB store
 *   (src/future/pack-b-store.js); the default in-memory store implements
 *   the same surface over arrays for tests.
 *
 * Enforces:
 *   - 401 when unauthenticated
 *   - 403 when missing money.view on pricing/estimating extension routes
 *   - 404 on cross-workspace access
 *   - 400 cannot_build_parked_row if any "Can't make" row is submitted for activation
 *   - All outbound flags OFF by default
 */

import * as engine from './pack-b-engine.js';

function createInMemoryPackBStore() {
  let nextId = 1;
  const store = {
    nextId: () => nextId++,
    registerItems: [],
    firecrawlJobs: [],
    jnBoards: [],
    bluebeamSets: [],
    checklists: [],
    semrushAudits: [],
    extensions: [],

    // Async method surface shared with the MariaDB store
    // (src/future/pack-b-store.js): same calls, same returned row shapes,
    // backed here by the arrays above so tests keep one code path.
    async addRegisterItem(scope, item) {
      const row = { id: store.nextId(), workspaceId: scope.workspaceId, projectId: scope.projectId, ...item };
      store.registerItems.push(row);
      return row;
    },
    async addFirecrawlJob(scope, queued) {
      const row = { id: store.nextId(), workspaceId: scope.workspaceId, projectId: scope.projectId, ...queued };
      store.firecrawlJobs.push(row);
      return row;
    },
    async findFirecrawlJob(scope, id) {
      return store.firecrawlJobs.find(
        (j) => j.id === id && j.workspaceId === scope.workspaceId && j.projectId === scope.projectId
      ) || null;
    },
    async addBluebeamSet(scope, merged, setName) {
      const row = { id: store.nextId(), workspaceId: scope.workspaceId, projectId: scope.projectId, setName, ...merged };
      store.bluebeamSets.push(row);
      return row;
    },
    async addChecklist(scope, built) {
      const row = { id: store.nextId(), workspaceId: scope.workspaceId, projectId: scope.projectId, ...built };
      store.checklists.push(row);
      return row;
    },
    async addSemrushAudit(scope, report) {
      const row = { id: store.nextId(), workspaceId: scope.workspaceId, projectId: scope.projectId, ...report };
      store.semrushAudits.push(row);
      return row;
    },
    async addExtension(scope, built) {
      const row = { id: store.nextId(), workspaceId: scope.workspaceId, projectId: scope.projectId, ...built };
      store.extensions.push(row);
      return row;
    }
  };
  return store;
}

function requireScope(getScope, req, reply, { money = false } = {}) {
  const scope = typeof getScope === 'function' ? getScope(req) : null;
  if (!scope || !scope.workspaceId || !scope.projectId) {
    reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  if (money && !scope.canMoney) {
    reply.code(403).send({ error: 'forbidden_money_view_required' });
    return null;
  }
  return scope;
}

function mountPackB(app, { getScope, store = createInMemoryPackBStore(), env = process.env } = {}) {
  // Import verbatim future-needs-register.json rows (parks all "Can't make" rows automatically)
  app.post('/api/pack-b/register/import', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    try {
      const result = engine.importFutureRegisterJson((req.body && req.body.rows) || []);
      for (const item of [...result.buildable, ...result.parked]) {
        await store.addRegisterItem(scope, item);
      }
      reply.code(201).send({
        ok: true,
        summary: {
          total: result.total,
          buildableCount: result.buildable.length,
          parkedCount: result.parked.length,
          skippedCount: result.skipped.length,
          laneCounts: result.laneCounts
        }
      });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  // Activate a buildable row — strictly blocks "Can't make" rows
  app.post('/api/pack-b/register/activate', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    try {
      const cls = engine.assertNotParked(req.body || {});
      reply.code(200).send({ ok: true, statusBucket: cls.statusBucket, buildable: cls.buildable });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  // Firecrawl dark queue
  app.post('/api/pack-b/firecrawl/jobs', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    try {
      const queued = engine.queueFirecrawlJob({ ...(req.body || {}), env });
      const row = await store.addFirecrawlJob(scope, queued);
      reply.code(201).send({ ok: true, job: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  app.get('/api/pack-b/firecrawl/jobs/:id', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const id = Number(req.params.id);
    const job = await store.findFirecrawlJob(scope, id);
    if (!job) return reply.code(404).send({ error: 'not_found' });
    reply.send({ ok: true, job });
  });

  // Bluebeam slip-sheet sets
  app.post('/api/pack-b/bluebeam/sets/slip-sheet', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const merged = engine.slipSheetRevisionSet(req.body || {});
    const setName = String((req.body && req.body.setName) || 'Plan Set');
    const row = await store.addBluebeamSet(scope, merged, setName);
    reply.code(201).send({ ok: true, set: row });
  });

  // CompanyCam checklists & before/after pairs
  app.post('/api/pack-b/companycam/checklists', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    const built = engine.buildPhotoChecklist(req.body || {});
    const row = await store.addChecklist(scope, built);
    reply.code(201).send({ ok: true, checklist: row });
  });

  // Semrush keyword gap (DataForSEO honest-limit)
  app.post('/api/pack-b/semrush/keyword-gap', async (req, reply) => {
    const scope = requireScope(getScope, req, reply);
    if (!scope) return;
    try {
      const report = engine.buildKeywordGapReport(req.body || {});
      const row = await store.addSemrushAudit(scope, report);
      reply.code(201).send({ ok: true, report: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  // Money-gated Roofr / Jobber / Cotality / Estimating / Proposals extension route
  app.post('/api/pack-b/money/extensions', async (req, reply) => {
    const scope = requireScope(getScope, req, reply, { money: true });
    if (!scope) return;
    try {
      const built = engine.buildLaneExtension(req.body || {});
      const row = await store.addExtension(scope, built);
      reply.code(201).send({ ok: true, extension: row });
    } catch (err) {
      reply.code(400).send({ error: err.message });
    }
  });

  return { store };
}

export { mountPackB, createInMemoryPackBStore };
