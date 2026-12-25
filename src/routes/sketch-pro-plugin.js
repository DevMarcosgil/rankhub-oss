/**
 * RankHub Sketch Pro Fastify Plugin (Node 22 ESM)
 *
 * Mount pattern matches `src/routes/seo-fix-engine-plugin.js`:
 * - Ships dark behind `SKETCH_PRO=1` (default OFF). When OFF, registers zero
 *   routes so every Sketch Pro endpoint returns 404 and existing behavior is
 *   completely untouched.
 * - Resolves `{ workspaceId, projectId, userId }` from `req.auth || currentUser(req)`
 *   (handling the `{ user, workspace }` wrapper cleanly).
 * - Enforces `jobs.view` on reads and `money.edit` on writes via `src/field/team.js`.
 * - Persists to `field_estimate_sketches` (`kind='sketch-pro'`) and transfers
 *   lines to `field_estimate_items` through `src/field/estimating.js` `saveItems()`.
 */
import { config } from '../config.js';
import { currentUser } from '../auth.js';
import * as team from '../field/team.js';
import {
  isSketchProEnabled,
  normalizePositiveInt,
  loadSketchPro,
  saveSketchPro,
  transferSketchLinesToEstimate,
} from '../field/sketch-pro-store.js';

function handleStoreError(reply, err) {
  if (err && (err.crm || Number.isInteger(err.statusCode))) {
    return reply.code(err.statusCode || 400).send({ ok: false, error: err.message });
  }
  throw err;
}

export function registerSketchProPluginRoutes(instance, deps = {}) {
  const loadFn = deps.loadSketchPro || loadSketchPro;
  const saveFn = deps.saveSketchPro || saveSketchPro;
  const transferFn = deps.transferSketchLinesToEstimate || transferSketchLinesToEstimate;
  const canFn = deps.can || team.can;

  // 1. Load saved Sketch Pro JSON from field_estimate_sketches (kind='sketch-pro')
  instance.get('/field/estimate/:id/sketch', async (req, reply) => {
    const scope = req.scope;
    const estimateId = normalizePositiveInt(req.params && req.params.id);
    if (!estimateId || !scope?.workspaceId || !scope?.projectId) {
      return reply.code(400).send({ ok: false, error: 'Valid estimate id and project query param are required.' });
    }
    if (!(await canFn(scope, 'jobs.view'))) {
      return reply.code(403).send({ ok: false, error: 'Viewing an estimate sketch requires jobs.view permission.' });
    }
    try {
      const result = await loadFn(scope, estimateId);
      return reply.code(200).send(result);
    } catch (err) {
      return handleStoreError(reply, err);
    }
  });

  // 2. Save / Upsert Sketch Pro JSON into field_estimate_sketches (kind='sketch-pro')
  instance.post('/field/estimate/:id/sketch', async (req, reply) => {
    const scope = req.scope;
    const estimateId = normalizePositiveInt(req.params && req.params.id);
    if (!estimateId || !scope?.workspaceId || !scope?.projectId) {
      return reply.code(400).send({ ok: false, error: 'Valid estimate id and project id are required.' });
    }
    if (!(await canFn(scope, 'money.edit'))) {
      return reply.code(403).send({ ok: false, error: 'Saving an estimate sketch requires money.edit permission.' });
    }
    try {
      const result = await saveFn(scope, estimateId, req.body || {});
      return reply.code(200).send(result);
    } catch (err) {
      return handleStoreError(reply, err);
    }
  });

  // 3. Transfer checked Sketch Pro lines into field_estimate_items via estimating.js saveItems()
  instance.post('/field/estimate/:id/lines/from-sketch', async (req, reply) => {
    const scope = req.scope;
    const estimateId = normalizePositiveInt(req.params && req.params.id);
    if (!estimateId || !scope?.workspaceId || !scope?.projectId) {
      return reply.code(400).send({ ok: false, error: 'Valid estimate id and project id are required.' });
    }
    if (!(await canFn(scope, 'money.edit'))) {
      return reply.code(403).send({ ok: false, error: 'Transferring sketch lines requires money.edit permission.' });
    }
    try {
      const result = await transferFn(scope, estimateId, req.body || {});
      return reply.code(200).send(result);
    } catch (err) {
      return handleStoreError(reply, err);
    }
  });
}

export default async function sketchProPlugin(app, opts = {}) {
  const enabled = opts.enabled !== undefined
    ? Boolean(opts.enabled)
    : (Boolean(config.field?.sketchPro) || isSketchProEnabled());
  if (!enabled) return; // SKETCH_PRO off: register nothing so routes 404

  const resolveUser = opts.currentUser || currentUser;

  await app.register(async (instance) => {
    instance.addHook('preHandler', async (req, reply) => {
      const auth = req.auth || await resolveUser(req).catch(() => null);
      const user = auth?.user || auth;
      if (!user) return reply.code(401).send({ ok: false, error: 'Sign in required' });
      const projectId = normalizePositiveInt(
        req.query?.project || req.body?.projectId || req.body?.project_id || req.cookies?.rh_project
      );
      const workspaceId = normalizePositiveInt(
        user.workspace_id ?? user.workspaceId ?? auth?.workspace?.id
      );
      req.scope = {
        workspaceId,
        projectId,
        userId: normalizePositiveInt(user.id) || null,
      };
    });
    registerSketchProPluginRoutes(instance, opts.deps || {});
  });
}
