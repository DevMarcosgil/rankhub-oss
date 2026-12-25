// Signed-in exports for the online payments lists (GHL parity wave 2, lane 17): GET /crm/export/payments.csv?kind=transactions|orders|
// subscriptions&project=<id>. Same money gate as the Payments page (money.view); the project must belong to the signed-in workspace.
import { ownedProject } from '../connections.js';
import { can as fieldCan, permissionsFor } from '../field/team.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { exportCsv, KINDS } from '../crm/pay-export.js';

export default async function payStaffRoutes(app) {
  app.get('/crm/export/payments.csv', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const kind = String(req.query.kind || '');
    if (!KINDS.includes(kind)) return reply.code(400).send({ error: 'Choose transactions, orders or subscriptions' });
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'money.view'))) return reply.code(403).send({ error: 'Payments are hidden for your role: it needs the "money.view" permission.' });
    // W6.2: the same part-of-Payments rule as the page (a role limited to other parts gets no export of this one), and the cost column only for roles that see products.
    const perms = await permissionsFor(scope);
    const area = { transactions: 'transactions', orders: 'orders', subscriptions: 'subscriptions' }[kind];
    if (areaDecision(perms, area) === false) return reply.code(403).send({ error: `This export needs pay.${area}.` });
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('Content-Disposition', `attachment; filename="${kind}.csv"`);
    return exportCsv(scope, kind, { withCost: areaDecision(perms, 'products') !== false });
  });
}
