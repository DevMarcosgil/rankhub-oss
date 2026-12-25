import { resolveFacilityPageUrls, renderTwoKeyFacilityView, submitVolunteerAction, buildPortfolioRollup } from './facility-generalized.js';

export function mountPackG(app, { getScope } = {}) {
  const facilityStore = new Map();

  function requireScope(req, reply) {
    const scope = typeof getScope === 'function' ? getScope(req) : null;
    if (!scope || !scope.workspaceId) {
      reply.code(401).send({ error: 'Authentication required' });
      return null;
    }
    return scope;
  }

  app.post('/api/facility/pages', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const urls = resolveFacilityPageUrls(req.body && req.body.slug);
    const rec = { id: facilityStore.size + 1, workspace_id: scope.workspaceId, project_id: scope.projectId || 0, ...urls };
    facilityStore.set(rec.id, rec);
    return reply.code(201).send(rec);
  });

  app.get('/api/facility/pages/:id', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const rec = facilityStore.get(Number(req.params.id));
    if (!rec || Number(rec.workspace_id) !== Number(scope.workspaceId)) return reply.code(404).send({ error: 'Not found' });
    return reply.code(200).send(rec);
  });

  app.post('/api/facility/portfolio/rollup', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(buildPortfolioRollup((req.body && req.body.buildings) || []));
  });

  app.post('/api/facility/volunteer-action', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const res = submitVolunteerAction(req.body || {});
    return reply.code(res.allowed ? 200 : 400).send(res);
  });

  app.post('/api/facility/two-key-preview', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const body = req.body || {};
    if (body.keyRole === 'elder' && !scope.canMoney) return reply.code(403).send({ error: 'Money permission required for Elder Key costs' });
    return reply.code(200).send(renderTwoKeyFacilityView(body));
  });

  return { pack: 'pack-g', mounted: true };
}
