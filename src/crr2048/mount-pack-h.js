import { buildStormReceipt, buildRoofPassport, buildLeakDetectiveHypothesis, buildVerdictFirstDoc, getElGemeloCopy } from './crr-2048-engine.js';

export function mountPackH(app, { getScope } = {}) {
  const passportStore = new Map();

  function requireScope(req, reply) {
    const scope = typeof getScope === 'function' ? getScope(req) : null;
    if (!scope || !scope.workspaceId) {
      reply.code(401).send({ error: 'Authentication required' });
      return null;
    }
    return scope;
  }

  app.post('/api/crr2048/storm-receipt', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(buildStormReceipt(req.body || {}));
  });

  app.post('/api/crr2048/passport', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const p = buildRoofPassport(req.body || {});
    const rec = { id: passportStore.size + 1, workspace_id: scope.workspaceId, ...p };
    passportStore.set(rec.id, rec);
    return reply.code(201).send(rec);
  });

  app.get('/api/crr2048/passport/:id', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    const rec = passportStore.get(Number(req.params.id));
    if (!rec || Number(rec.workspace_id) !== Number(scope.workspaceId)) return reply.code(404).send({ error: 'Not found' });
    return reply.code(200).send(rec);
  });

  app.post('/api/crr2048/leak-detective', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(buildLeakDetectiveHypothesis(req.body || {}));
  });

  app.post('/api/crr2048/verdict', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(buildVerdictFirstDoc(req.body || {}));
  });

  app.get('/api/crr2048/el-gemelo', async (req, reply) => {
    const scope = requireScope(req, reply);
    if (!scope) return;
    return reply.code(200).send(getElGemeloCopy((req.query && req.query.lang) || 'es'));
  });

  return { pack: 'pack-h', mounted: true };
}
