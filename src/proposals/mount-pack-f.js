import {
  PROPOSAL_COVERS,
  INTERIOR_LINE_LIBRARY_15,
  PHOTO_ROUTINE_SIX_SHOTS,
  compileScopeChecklistToQuantities,
  routePhotoRoutine,
  renderProposalTemplate,
  priceProposalLines,
  evaluateUnopenedNudge,
  executeProposalSignoff,
} from './proposal-covers-engine.js';

export function mountPackF(app, { getScope } = {}) {
  const proposalStore = [];

  function requireScope(req, reply) {
    const scope = typeof getScope === 'function' ? getScope(req) : null;
    if (!scope || !scope.workspaceId) {
      reply.code(401).send({ error: 'Authentication required' });
      return null;
    }
    return scope;
  }

  app.get('/api/proposals/covers/catalog', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send({
      workspace_id: scope.workspaceId,
      covers: PROPOSAL_COVERS,
      interior_library_15: INTERIOR_LINE_LIBRARY_15,
      photo_routine_6: PHOTO_ROUTINE_SIX_SHOTS,
    });
  });

  app.post('/api/proposals/covers/checklist', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const body = req.body || {};
    return reply.code(200).send(compileScopeChecklistToQuantities(body.lines || [], body.photo_count || 0));
  });

  app.post('/api/proposals/covers/photos', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(routePhotoRoutine((req.body && req.body.shots) || []));
  });

  app.post('/api/proposals/covers/price', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (!scope.canMoney) return reply.code(403).send({ error: 'Money permission required' });
    const body = req.body || {};
    return reply.code(200).send(priceProposalLines(body.lines || [], body.margin_rate ?? null));
  });

  app.post('/api/proposals/covers/create', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const body = req.body || {};
    const rendered = renderProposalTemplate(body);
    const rec = {
      id: proposalStore.length + 1,
      workspace_id: Number(scope.workspaceId),
      project_id: Number(scope.projectId || 0),
      ...rendered,
    };
    proposalStore.push(rec);
    return reply.code(201).send(rec);
  });

  app.get('/api/proposals/covers/:id', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const id = Number(req.params && req.params.id);
    const found = proposalStore.find((p) => p.id === id && Number(p.workspace_id) === Number(scope.workspaceId));
    if (!found) return reply.code(404).send({ error: 'Proposal not found' });
    return reply.code(200).send(found);
  });

  app.post('/api/proposals/covers/nudge-check', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(evaluateUnopenedNudge(req.body || {}));
  });

  app.post('/api/proposals/covers/sign', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(
      executeProposalSignoff({
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        ...(req.body || {}),
      })
    );
  });

  return { pack: 'pack-f', mounted: true };
}
