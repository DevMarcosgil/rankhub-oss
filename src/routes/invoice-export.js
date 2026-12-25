// Signed-in CSV of the invoice list (Roofr walk row RX-w4-06, lane K): GET /crm/export/invoices.csv?project=<id>&invs=<statuses>&invq=<text>&ids=<ticked>.
// Same money gate as the Payments page (money.view); the project must belong to the signed-in workspace.
import { ownedProject } from '../connections.js';
import { can as fieldCan } from '../field/team.js';
import { invoiceExport } from '../crm/invoice-list.js';

export default async function invoiceExportRoutes(app) {
  app.get('/crm/export/invoices.csv', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'money.view'))) return reply.code(403).send({ error: 'Payments are hidden for your role: it needs the "money.view" permission.' });
    const { csv } = await invoiceExport(scope, req.query);
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('Content-Disposition', 'attachment; filename="invoices.csv"').send(csv);
  });
}
