// src/ros/office-routes.js — Office v1, ROS surface (/ros/office, /ros/office/document,
// /ros/office/document-view). Same records, same store (src/office/documents.js) as the Classic
// tool pages (src/tools/office.js): library + templates, the Docs editor (vendored Vditor) and a
// print-ready view. Mounted with the other ROS native mounts in src/app.js. Guard: a signed-in
// session whose workspace carries the Field app (Office rides that entitlement), on its own
// project — anything else is 403/404, never a leak.
import { ownerGrowShell } from './strategy-navigation.js';
import * as docs from '../office/documents.js';
import { richToHtml } from '../field/rich-text.js';

const LIST = '/ros/office';
const DOC = '/ros/office/document';
const VIEW = '/ros/office/document-view';

export function mountOffice(app) {
  const guard = async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!req.auth || req.auth.kind !== 'session') return reply.code(403).send({ error: 'sign_in_required' });
    if (!req.apps?.has('field')) return reply.code(403).send({ error: 'office_not_entitled' });
    const scope = req.packScope;
    if (!scope?.projectId || req.query.project !== String(scope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  };
  const scopeOf = (req) => ({ workspaceId: req.packScope.workspaceId, projectId: req.packScope.projectId, userId: req.auth.user.id });
  const link = (req, path, extra = '') => `${path}?project=${req.packScope.projectId}${extra}`;

  async function listPage(req, reply, error = '') {
    const s = scopeOf(req);
    const search = String(req.query.q || '');
    const rows = await docs.listDocuments(s, { search });
    const templates = await docs.listDocuments(s, { templates: true });
    return reply.view('ros/office.ejs', {
      rows, templates, search, saved: req.query.saved === '1' && !error, error,
      projectId: s.projectId, listPath: LIST, docPath: DOC, viewPath: VIEW,
      ...await ownerGrowShell(req, s.projectId, '/office/documents'),
    });
  }
  async function docPage(req, reply, error = '') {
    const s = scopeOf(req);
    const doc = await docs.readDocument(s, req.query.id);
    const links = await docs.listLinkOptions(s);
    return reply.view('ros/office-document.ejs', {
      doc, jobs: links.jobs, contacts: links.contacts, contentMax: docs.CONTENT_MAX,
      saved: req.query.saved === '1' && !error, error,
      projectId: s.projectId, listPath: LIST, docPath: DOC, viewPath: VIEW,
      ...await ownerGrowShell(req, s.projectId, '/office/document'),
    });
  }
  async function viewPage(req, reply, error = '') {
    const s = scopeOf(req);
    const doc = await docs.readDocument(s, req.query.id);
    return reply.view('ros/office-document-view.ejs', {
      doc, html: richToHtml(doc.content || ''), error,
      projectId: s.projectId, listPath: LIST, docPath: DOC, viewPath: VIEW,
      ...await ownerGrowShell(req, s.projectId, '/office/document-view'),
    });
  }
  const crmFail = async (req, reply, e, page) => {
    if (!e.crm) throw e;
    reply.code(e.statusCode);
    return page(req, reply, e.message);
  };

  app.get(LIST, { preHandler: guard }, async (req, reply) => {
    try { return await listPage(req, reply); } catch (e) { return crmFail(req, reply, e, listPage); }
  });
  app.post(LIST, { preHandler: guard }, async (req, reply) => {
    const body = req.body || {};
    const s = scopeOf(req);
    try {
      if (body.action === 'create' || body.action === 'create-from-template') {
        const created = await docs.createDocument(s, body.action === 'create' ? { title: body.title } : { template_id: body.template_id, title: body.title });
        return reply.redirect(link(req, DOC, `&id=${created.id}`), 303);
      }
      if (body.action === 'delete') {
        await docs.archiveDocument(s, body.id);
        return reply.redirect(link(req, LIST, '&saved=1'), 303);
      }
      reply.code(400);
      return listPage(req, reply, 'Unknown action');
    } catch (e) { return crmFail(req, reply, e, listPage); }
  });
  app.get(DOC, { preHandler: guard }, async (req, reply) => {
    try { return await docPage(req, reply); } catch (e) { if (!e.crm) throw e; reply.code(e.statusCode); return listPage(req, reply, e.message); }
  });
  app.post(DOC, { preHandler: guard }, async (req, reply) => {
    const body = req.body || {};
    const s = scopeOf(req);
    try {
      if (body.action === 'save') {
        await docs.updateDocument(s, body.id, body);
        return reply.redirect(link(req, DOC, `&id=${Number(body.id) || ''}&saved=1`), 303);
      }
      if (body.action === 'save-as-template') {
        await docs.saveAsTemplate(s, body.id);
        return reply.redirect(link(req, DOC, `&id=${Number(body.id) || ''}&saved=1`), 303);
      }
      if (body.action === 'delete') {
        await docs.archiveDocument(s, body.id);
        return reply.redirect(link(req, LIST, '&saved=1'), 303);
      }
      reply.code(400);
      return docPage(req, reply, 'Unknown action');
    } catch (e) { return crmFail(req, reply, e, docPage); }
  });
  app.get(VIEW, { preHandler: guard }, async (req, reply) => {
    try { return await viewPage(req, reply); } catch (e) { if (!e.crm) throw e; reply.code(e.statusCode); return listPage(req, reply, e.message); }
  });
}
