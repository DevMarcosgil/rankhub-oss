// Staff-only helpers for the native site builder (lane 11): the draft preview that the builder shows in an iframe.
// Public pages live in src/routes/sites-public.js; the pages people click in the app are the tools in src/tools/crm-sites-builder.js.
import { ownedProject } from '../connections.js';
import { ownedPage, ownedSite } from '../sites/store.js';
import { renderDraft, makeEnv, notFound } from '../sites/serve.js';
import { renderPostPreview } from '../sites/serve-extra.js';
import { getPost } from '../sites/blog.js';
import { autosaveOf } from '../sites/blog-w54.js';
import { one } from '../db.js';
import { qrPng } from '../field/qr-png.js';
import { config } from '../config.js';
import * as C from '../sites/commerce.js';
import { packingSlipHtml } from '../sites/packing-slip.js';
import * as qrPlus from '../crm/qr-plus.js';

export default async function siteStaffRoutes(app) {
  app.get('/crm/sites/preview/:pageId', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return notFound(reply);
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    let page; let site;
    try { page = await ownedPage(scope, req.params.pageId); site = await ownedSite(scope, page.site_id); } catch (e) { if (e.crm) return notFound(reply); throw e; }
    const out = await renderDraft(site, page, req.query.v, makeEnv(req, reply, { mode: 'preview', base: '#' }));
    if (!out) return notFound(reply);
    // sandbox: the draft runs without this app's origin, cookies or storage, even when it carries the owner's own code.
    reply.header('Content-Security-Policy', `${out.csp ? `${out.csp}; ` : ''}sandbox allow-scripts allow-forms allow-popups`);
    return reply.code(200).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').header('X-Frame-Options', 'SAMEORIGIN').header('X-Content-Type-Options', 'nosniff').send(out.html);
  });

  // W5.4 D-A4-065: preview of a blog post as it will look, drafts included, or of its auto-saved text (?autosave=1). Staff only, never indexed, sandboxed
  // like the page preview. Comments are not drawn here.
  app.get('/crm/sites/post-preview/:postId', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return notFound(reply);
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    let post; let site;
    try { post = await getPost(scope, req.params.postId); site = await ownedSite(scope, post.site_id); } catch (e) { if (e.crm) return notFound(reply); throw e; }
    const auto = req.query.autosave === '1' ? autosaveOf(post) : null;
    const out = await renderPostPreview(site, post, makeEnv(req, reply, { mode: 'preview', base: '#' }), { autosave: auto?.fields || null });
    reply.header('Content-Security-Policy', `${out.csp ? `${out.csp}; ` : ''}sandbox allow-scripts allow-forms allow-popups`);
    return reply.code(200).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').header('X-Frame-Options', 'SAMEORIGIN').header('X-Content-Type-Options', 'nosniff').send(out.html);
  });

  // W6.4 D-A4-043 (flag storePackingSlip): a printable packing slip for one order. Staff only, never indexed, no script.
  app.get('/crm/sites/packing-slip/:orderId', async (req, reply) => {
    if (!config.crm.storePackingSlip) return notFound(reply);
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return notFound(reply);
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    let slip;
    try { slip = await C.packingSlip(scope, req.params.orderId); } catch (e) { if (e.crm) return notFound(reply); throw e; }
    return reply.code(200).type('text/html; charset=utf-8').header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex, nofollow')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; form-action 'none'").header('X-Content-Type-Options', 'nosniff')
      .send(packingSlipHtml(slip));
  });

  // A saved QR code as a PNG file (print-ready). The code must belong to the signed-in project.
  app.get('/crm/qr/:file', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const m = /^(\d{1,15})\.png$/.exec(String(req.params.file));
    if (!m) return reply.code(404).send();
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send();
    const code = await one('SELECT name, target_url, kind, payload FROM crm_qr_codes WHERE id=? AND workspace_id=? AND project_id=?', [Number(m[1]), req.auth.workspace.id, project.id]);
    if (!code) return reply.code(404).send();
    const png = qrPng(code.payload || code.target_url, { scale: 10, border: 4 });
    const safe = String(code.name).replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 60) || 'qr-code';
    return reply.type('image/png').header('Content-Disposition', `attachment; filename="${safe}.png"`).header('X-Content-Type-Options', 'nosniff').send(png);
  });

  // Lane L (CRM_QR_PLUS, D-A4-090): several saved QR codes of the signed-in project as one zip of PNG or SVG files. ?ids=1,2,3 or ?folder=<id>&format=png|svg.
  // Registered only with the flag on, so with it off this path is not a route.
  if (config.crm.qrPlus) {
    app.get('/crm/qr-download.zip', async (req, reply) => {
      if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
      const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
      const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
      if (!project) return reply.code(404).send();
      try {
        const out = await qrPlus.bulkDownload({ workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id }, { ids: req.query.ids ?? req.query.qr_ids, folder: req.query.folder, format: req.query.format });
        return reply.type('application/zip').header('Content-Disposition', `attachment; filename="qr-codes-${out.format}.zip"`).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(out.zip);
      } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
    });
  }
}
