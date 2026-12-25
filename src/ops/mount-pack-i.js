import { buildSeoActionQueue, appendLinkScan, EOS_ROLES, buildRoleTodayConsole, SEED_OWNED_DOMAINS } from './ops-engines.js';

export function mountPackI(app, { getScope } = {}) {
  const linkStore = new Map();

  function requireScope(req, reply) {
    const scope = typeof getScope === 'function' ? getScope(req) : null;
    if (!scope || !scope.workspaceId) {
      reply.code(401).send({ error: 'Authentication required' });
      return null;
    }
    return scope;
  }

  app.post('/api/ops/seo-action-queue', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send({ workspace_id: scope.workspaceId, ...buildSeoActionQueue(req.body || {}) });
  });

  app.post('/api/ops/links/scan', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const prev = linkStore.get(scope.workspaceId) || [];
    const res = appendLinkScan(prev, (req.body && req.body.edges) || [], 1);
    linkStore.set(scope.workspaceId, res.edges);
    return reply.code(200).send({ workspace_id: scope.workspaceId, seed_domains: SEED_OWNED_DOMAINS, ...res });
  });

  app.get('/api/ops/links/:workspaceId', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (Number(req.params.workspaceId) !== Number(scope.workspaceId)) {
      return reply.code(404).send({ error: 'Not found' });
    }
    return reply.code(200).send({ workspace_id: scope.workspaceId, edges: linkStore.get(scope.workspaceId) || [] });
  });

  app.post('/api/ops/eos/today', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const body = req.body || {};
    if (['Owner', 'CFO'].includes(body.role) && !scope.canMoney) {
      return reply.code(403).send({ error: 'Money permission required for financial role scorecard' });
    }
    return reply.code(200).send({ workspace_id: scope.workspaceId, roles: EOS_ROLES, ...buildRoleTodayConsole(body) });
  });

  return { pack: 'pack-i', mounted: true };
}
