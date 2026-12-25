import { createFacilityCardEditorService, isFacilityCardEditorEnabled } from '../field/facility-card-editor.js';

/**
 * Owner/Admin Fastify route plugin for the Facility Maintenance Card Editor.
 * - Strictly scoped to authenticated workspace + project (never public /facility/:slug).
 * - Ships dark behind FACILITY_CARD_EDITOR=1 (flag OFF returns 404 on every endpoint).
 * - Uses `rule_id` end-to-end to match src/field/maintenance.js (saveRule / deleteRule).
 */
export function resolveFacilityScope(req) {
  const user = req.auth?.user || req.user || null;
  const workspaceId = Number(user?.workspace_id || user?.workspaceId || req.workspace?.id || 0);
  const projectId = Number(req.body?.project_id || req.query?.project_id || req.query?.project || req.project?.id || 0);
  if (!user || !workspaceId || !projectId) {
    return null;
  }
  return { workspaceId, projectId, userId: Number(user.id || 0) };
}

export default async function facilityCardEditorPlugin(app, opts = {}) {
  const env = opts.env || process.env;
  const service =
    opts.service ||
    createFacilityCardEditorService({
      maintStore: opts.maintStore,
      templateStore: opts.templateStore,
      queryContacts: opts.queryContacts,
      env,
    });

  app.get('/api/field/facility/cards', async (req, reply) => {
    if (!isFacilityCardEditorEnabled(env)) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const scope = resolveFacilityScope(req);
    if (!scope) return reply.code(401).send({ error: 'Authentication and project scope required' });
    try {
      const state = await service.getEditorState(scope);
      return reply.send(state);
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message });
    }
  });

  app.post('/api/field/facility/cards', async (req, reply) => {
    if (!isFacilityCardEditorEnabled(env)) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const scope = resolveFacilityScope(req);
    if (!scope) return reply.code(401).send({ error: 'Authentication and project scope required' });
    try {
      const saved = await service.saveCard(scope, req.body || {});
      return reply.send({ ok: true, rule: saved });
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message });
    }
  });

  app.post('/api/field/facility/cards/:rule_id/delete', async (req, reply) => {
    if (!isFacilityCardEditorEnabled(env)) {
      return reply.code(404).send({ error: 'Not found' });
    }
    const scope = resolveFacilityScope(req);
    if (!scope) return reply.code(401).send({ error: 'Authentication and project scope required' });
    try {
      const result = await service.removeCard(scope, { rule_id: req.params?.rule_id });
      return reply.send({ ok: true, deleted: result });
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message });
    }
  });
}
