import { buildRosNativeShellLocals } from './ros-native-shell.js';

const root = '/ros/grow/market';
export function marketOwner(auth) {
  return auth?.kind === 'session' && auth.user?.role === 'owner' && !auth.support && !auth.impersonator && !auth.internal;
}

function ownerOnly(fn) {
  return async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    if (!marketOwner(req.auth)) return reply.code(403).send({ error: 'Owner sign-in required.' });
    if (!req.packScope?.projectId || !(req.body?.project ?? req.query?.project)) {
      return reply.code(400).send({ error: 'Choose a business first.' });
    }
    try {
      return await fn(req, reply, req.packScope);
    } catch (err) {
      if (!err.crm) throw err;
      if (req.method === 'POST' && req.query.format !== 'json' && [400, 409].includes(err.statusCode)) {
        reply.code(err.statusCode);
        return marketPage(req, reply, req.packScope, err.message);
      }
      return reply.code(err.statusCode).send({ error: err.message });
    }
  };
}

async function marketPage(req, reply, { workspaceId, projectId }, formError = null) {
  const { readMarketPage } = await import('../seo/market-history.js');
  const data = await readMarketPage(workspaceId, projectId, formError ? null : req.query.month);
  if (req.query.format === 'json') return data;
  if (!formError && req.query.format === 'csv') {
    const { toCsv } = await import('../util/csv.js');
    const columns = ['month', 'domain', 'keywords', 'topTenKeywords', 'coveragePct', 'matched', 'deltaPctPoints', 'gains', 'losses',
      'rankingKeywords', 'estimatedTraffic', 'estimateDate', 'etvChangePct', 'evidenceUrl', 'observedAt', 'recommendation'].map(key => ({ key }));
    const rows = data.report.rows.map(row => ({ ...row, deltaPctPoints: row.deltaPct, estimatedTraffic: row.etv }));
    return reply.type('text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="market-' + data.report.month + '.csv"').send(toCsv(columns, rows));
  }
  const { q } = await import('../db.js');
  const projects = await q('SELECT id,name,brand_key FROM projects WHERE workspace_id=? ORDER BY id', [workspaceId]);
  const project = projects.find(r => r.id === projectId);
  if (!project) return reply.code(404).send({ error: 'Business not found.' });
  return reply.view('ros/page-market.ejs', {
    ...data, project, projectId, formError,
    ...buildRosNativeShellLocals(req, { projects, project }, {
      projectId, backHref: '/ros/grow?project=' + projectId, backLabel: 'Grow',
      classicHref: '/traffic/competitor-monitoring?project=' + projectId,
    }),
  });
}

export function registerMarketReports(app) {
  app.get('/ros/grow/market', ownerOnly(marketPage));
  app.post('/ros/grow/market', ownerOnly(async (req, reply, scope) => {
    const { saveMarketSchedule } = await import('../seo/market-history.js');
    await saveMarketSchedule(scope, req.body || {});
    return reply.redirect(root + '?project=' + scope.projectId + '#schedule', 303);
  }));
  return ['GET ' + root, 'POST ' + root];
}
