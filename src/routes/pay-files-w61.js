// W6.1 staff routes for the files on invoices and estimates (GHL-142) and the picture on a product (GHLD-15).
//   GET  /crm/doc-files/:id                 an attachment, as a download
//   GET  /crm/doc-files/product/:productId  a product's picture (inline: it is an image)
//   POST /crm/doc-files                     attach a file to a document (multipart: document_id + file, or JSON with content_base64)
//   POST /crm/doc-files/product             set a product's picture (multipart: product_id + file)
// Seeing needs money.view and changing needs money.edit, the same gates as the Payments page. Every read is scoped to the signed-in
// workspace and the chosen project, so another workspace's id is a plain 404.
import { ownedProject } from '../connections.js';
import { can as fieldCan, permissionsFor } from '../field/team.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { wantsJson } from '../security.js';
import { addDocFile, readDocFile, saveProductImage, readProductImage, downloadHeaders } from '../crm/pay-attach-w61.js';

export default async function payFilesW61Routes(app) {
  const scopeOf = async (req, reply, need) => {
    const projectId = Number(req.query?.project || req.body?.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) { reply.code(404).send({ error: 'Project not found' }); return null; }
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    if (!(await fieldCan(scope, need))) { reply.code(403).send({ error: `This needs the "${need}" permission.` }); return null; }
    return scope;
  };
  const guard = (fn) => async (req, reply) => {
    try { return await fn(req, reply); } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  };
  const send = (reply, file, inline) => { for (const [k, v] of Object.entries(downloadHeaders({ ...file }, { inline }))) reply.header(k, v); return reply.send(file.buffer); };
  const back = (req, reply, scope, extra = {}) => {
    if (wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json')) return extra;
    const tab = extra.product_id ? 'products' : 'invoices';
    const doc = extra.document_id ? `&doc=${extra.document_id}` : '';
    return reply.redirect(`/crm/payments?project=${scope.projectId}&tab=${tab}${doc}&saved=add-doc-file`, 303);
  };

  app.get('/crm/doc-files/product/:productId', guard(async (req, reply) => {
    const scope = await scopeOf(req, reply, 'money.view'); if (!scope) return reply;
    return send(reply, await readProductImage(scope, req.params.productId), true);
  }));
  app.get('/crm/doc-files/:id', guard(async (req, reply) => {
    const scope = await scopeOf(req, reply, 'money.view'); if (!scope) return reply;
    return send(reply, await readDocFile(scope, req.params.id), false);
  }));
  app.post('/crm/doc-files/product', guard(async (req, reply) => {
    const scope = await scopeOf(req, reply, 'money.edit'); if (!scope) return reply;
    // Same rule as the Products part of Payments: a granular role without pay.products may not change a product.
    if (areaDecision(await permissionsFor(scope), 'products') === false) return reply.code(403).send({ error: 'Your role does not include Payments products (pay.products).' });
    return back(req, reply, scope, await saveProductImage(scope, req.body || {}));
  }));
  app.post('/crm/doc-files', guard(async (req, reply) => {
    const scope = await scopeOf(req, reply, 'money.edit'); if (!scope) return reply;
    return back(req, reply, scope, await addDocFile(scope, req.body || {}));
  }));
}
