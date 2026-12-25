/**
 * RankHub Sketch Pro Server-Side Persistence & Estimate Transfer Addon (v2.4 — Real Store)
 * Node 22 ESM — re-pointed to the real `field_estimate_sketches` (336/377/378/724)
 * and `field_estimate_items` (via `src/field/estimating.js` `saveItems()`).
 *
 * Production mount: register `src/routes/sketch-pro-plugin.js` in `src/app.js`
 * (ships dark behind `SKETCH_PRO=1`, default OFF).
 *
 * This module keeps `registerSketchProRoutes(app, deps)` and `sanitizeSketchLine()`
 * exported for direct mounting and unit tests, delegating to `src/field/sketch-pro-store.js`.
 */
import {
  SKETCH_PRO_KIND,
  SKETCH_PRO_DEFAULT_NAME,
  isSketchProEnabled,
  normalizePositiveInt,
  sanitizeSketchLine,
  buildEstimateItemInput,
  loadSketchPro,
  saveSketchPro,
  transferSketchLinesToEstimate,
} from '../src/field/sketch-pro-store.js';

function resolveScopeFromRequest(request) {
  const auth = request.auth || null;
  const user = (auth && auth.user) || request.user || auth || null;
  const workspaceId = normalizePositiveInt(
    (request.scope && request.scope.workspaceId) ||
    (user && (user.workspace_id ?? user.workspaceId)) ||
    (auth && auth.workspace && auth.workspace.id) ||
    (request.query && request.query.workspace) ||
    1
  );
  const projectId = normalizePositiveInt(
    (request.scope && request.scope.projectId) ||
    (request.query && request.query.project) ||
    (request.body && (request.body.projectId || request.body.project_id))
  );
  const userId = normalizePositiveInt(
    (request.scope && request.scope.userId) || (user && user.id)
  );
  return { workspaceId, projectId, userId };
}

function adaptDbDeps(db) {
  if (!db) return {};
  const queryRows = async (sql, params) => {
    const res = await db.query(sql, params);
    return Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res;
  };
  const oneFn = async (sql, params) => {
    const rows = await queryRows(sql, params);
    return Array.isArray(rows) ? (rows[0] || null) : rows;
  };
  const txFn = async (fn) => {
    const adapter = {
      get: oneFn,
      all: queryRows,
      run: async (sql, params) => {
        const res = await db.query(sql, params);
        return Array.isArray(res) ? (res[0] || {}) : res;
      },
    };
    return fn(adapter);
  };
  return { one: oneFn, tx: txFn };
}

function registerSketchProRoutes(app, deps = {}) {
  if (!app || typeof app.get !== 'function' || typeof app.post !== 'function') {
    throw new Error('Fastify app instance with .get() and .post() is required.');
  }

  // Respect SKETCH_PRO flag when enforceFlag is enabled (default OFF in production plugin).
  if (deps.enforceFlag && !(deps.enabled !== undefined ? Boolean(deps.enabled) : isSketchProEnabled())) {
    return;
  }

  const storeDeps = {
    ...(deps.db ? adaptDbDeps(deps.db) : {}),
    ...(deps.readEstimate ? { readEstimate: deps.readEstimate } : {}),
    ...(deps.saveItems ? { saveItems: deps.saveItems } : {}),
  };

  // 1. Load saved Sketch Pro JSON from field_estimate_sketches (kind='sketch-pro')
  app.get('/field/estimate/:id/sketch', async (request, reply) => {
    const estimateId = normalizePositiveInt(request.params && request.params.id);
    const scope = resolveScopeFromRequest(request);
    if (!estimateId || !scope.projectId || !scope.workspaceId) {
      return reply.code(400).send({ ok: false, error: 'Valid estimate id and project query param are required.' });
    }
    try {
      const result = await loadSketchPro(scope, estimateId, storeDeps);
      return reply.code(200).send(result);
    } catch (err) {
      if (err && (err.crm || Number.isInteger(err.statusCode))) {
        return reply.code(err.statusCode || 400).send({ ok: false, error: err.message });
      }
      throw err;
    }
  });

  // 2. Save / Upsert Sketch Pro JSON into field_estimate_sketches (kind='sketch-pro')
  app.post('/field/estimate/:id/sketch', async (request, reply) => {
    const estimateId = normalizePositiveInt(request.params && request.params.id);
    const scope = resolveScopeFromRequest(request);
    if (!estimateId || !scope.projectId || !scope.workspaceId) {
      return reply.code(400).send({ ok: false, error: 'Valid estimate id and project id are required.' });
    }
    try {
      const result = await saveSketchPro(scope, estimateId, request.body || {}, storeDeps);
      return reply.code(200).send(result);
    } catch (err) {
      if (err && (err.crm || Number.isInteger(err.statusCode))) {
        return reply.code(err.statusCode || 400).send({ ok: false, error: err.message });
      }
      throw err;
    }
  });

  // 3. Transfer checked Quantities + Scope Assembly lines into field_estimate_items via estimating.js saveItems()
  app.post('/field/estimate/:id/lines/from-sketch', async (request, reply) => {
    const estimateId = normalizePositiveInt(request.params && request.params.id);
    const scope = resolveScopeFromRequest(request);
    if (!estimateId || !scope.projectId || !scope.workspaceId) {
      return reply.code(400).send({ ok: false, error: 'Valid estimate id and project id are required.' });
    }
    try {
      const result = await transferSketchLinesToEstimate(scope, estimateId, request.body || {}, storeDeps);
      return reply.code(200).send(result);
    } catch (err) {
      if (err && (err.crm || Number.isInteger(err.statusCode))) {
        return reply.code(err.statusCode || 400).send({ ok: false, error: err.message });
      }
      throw err;
    }
  });
}

export {
  SKETCH_PRO_KIND,
  SKETCH_PRO_DEFAULT_NAME,
  isSketchProEnabled,
  sanitizeSketchLine,
  buildEstimateItemInput,
  registerSketchProRoutes,
};
