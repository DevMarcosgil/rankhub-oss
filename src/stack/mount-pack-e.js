import { applyOfflineOutboxBatch, auditNonFastifySurfaces } from './offline-sync-engine.js';

export function mountPackE(app, { getScope } = {}) {
  const receiptStore = new Map();

  function requireScope(req, reply) {
    const scope = typeof getScope === 'function' ? getScope(req) : null;
    if (!scope || !scope.workspaceId) {
      reply.code(401).send({ error: 'Authentication required' });
      return null;
    }
    return scope;
  }

  // Step 4: HTMX partial endpoints for Classic board, contacts, payments (preserving permissions)
  app.get('/partials/classic/board-filter', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send({ partial: 'board-filter', workspace_id: scope.workspaceId, htmx: true });
  });

  app.get('/partials/classic/payments-filter', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    if (!scope.canMoney) return reply.code(403).send({ error: 'Money permission required' });
    return reply.code(200).send({ partial: 'payments-filter', workspace_id: scope.workspaceId, htmx: true });
  });

  // Step 5: Offline sync outbox endpoint (idempotent, exactly-once)
  app.post('/api/stack/offline-sync', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const res = applyOfflineOutboxBatch({
      workspaceId: scope.workspaceId,
      existingByUuid: receiptStore,
      batch: (req.body && req.body.batch) || [],
    });
    return reply.code(200).send(res);
  });

  app.post('/api/stack/hygiene-audit', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(auditNonFastifySurfaces((req.body && req.body.files) || []));
  });

  return { pack: 'pack-e', mounted: true };
}
