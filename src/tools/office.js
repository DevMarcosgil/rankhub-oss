// src/tools/office.js — Office v1, Classic surface (/office/documents, /office/document,
// /office/document-view). The document library + templates + the Docs editor (vendored Vditor,
// public/vendor/vditor). The ROS surface for the same records is src/ros/office-routes.js; both
// call the one store (src/office/documents.js), so the two surfaces cannot drift. Writes are POSTs
// with an `action`, like the other tool pages.
import { registerTool } from './registry.js';
import * as docs from '../office/documents.js';
import { richToHtml } from '../field/rich-text.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const src = () => ({ name: 'RankHub Office (own records)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Create a project first. Office documents belong to a business.', source: src() });
const DONE = { create: 'Document created.', 'create-from-template': 'Document created from the template.', save: 'Document saved.', 'save-as-template': 'Saved as a template — find it on the Templates shelf.', delete: 'Document deleted.' };

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.';
    if (back) vm.redirect = typeof back === 'function' ? back(done.result, done.action) : back;
  }
  return vm;
}
const failed = (e) => ({ state: 'error', statusCode: e.statusCode, message: e.message, source: src() });
const param = (ctx, ...keys) => { for (const k of keys) { const v = ctx.req.query?.[k]; if (v != null && v !== '') return v; } return null; };

const officeDocumentsHandler = async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const done = await perform(ctx, {
    create: (b, sc) => docs.createDocument(sc, { title: b.title }),
    'create-from-template': (b, sc) => docs.createDocument(sc, { template_id: b.template_id, title: b.title }),
    delete: (b, sc) => docs.archiveDocument(sc, b.id),
  });
  if (done.action && !done.statusCode && done.action !== 'delete') {
    return finish({ state: 'ok', view: 'office-documents', source: src(), extra: {} }, done, `/office/document?project=${pid}&id=${done.result.id}`);
  }
  const search = String(param(ctx, 'q') || '');
  let rows, templates;
  try {
    rows = await docs.listDocuments(s, { search });
    templates = await docs.listDocuments(s, { templates: true });
  } catch (e) { if (e.crm) return failed(e); throw e; }
  const vm = { state: 'ok', view: 'office-documents', source: src(), extra: { rows, templates, search } };
  return finish(vm, done, `/office/documents?project=${pid}`);
};
registerTool('office/documents', officeDocumentsHandler, { cost: 'local' });
// F1/B20: crm/documents is the key callers guess first — same handler, same data.
registerTool('crm/documents', officeDocumentsHandler, { cost: 'local' });

registerTool('office/document', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const done = await perform(ctx, {
    save: (b, sc) => docs.updateDocument(sc, b.id, b),
    'save-as-template': (b, sc) => docs.saveAsTemplate(sc, b.id),
    delete: (b, sc) => docs.archiveDocument(sc, b.id),
  });
  if (done.action === 'delete' && !done.statusCode) {
    return finish({ state: 'ok', view: 'office-document', source: src(), extra: {} }, done, `/office/documents?project=${pid}`);
  }
  const id = param(ctx, 'id') || (done.action === 'save' ? done.result?.id : null);
  if (!id) return { state: 'empty', message: 'Open a document from the Office library.', source: src() };
  let doc, links;
  try {
    doc = await docs.readDocument(s, id);
    links = await docs.listLinkOptions(s);
  } catch (e) { if (e.crm) return failed(e); throw e; }
  const vm = { state: 'ok', view: 'office-document', source: src(), extra: { doc, jobs: links.jobs, contacts: links.contacts, content_max: docs.CONTENT_MAX } };
  return finish(vm, done, `/office/document?project=${pid}&id=${doc.id}&saved=1`);
}, { cost: 'local' });

registerTool('office/document-view', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx);
  const id = param(ctx, 'id');
  if (!id) return { state: 'empty', message: 'Open a document from the Office library.', source: src() };
  let doc;
  try { doc = await docs.readDocument(s, id); } catch (e) { if (e.crm) return failed(e); throw e; }
  return { state: 'ok', view: 'office-document-view', source: src(), extra: { doc, html: richToHtml(doc.content || '') } };
}, { cost: 'local' });
