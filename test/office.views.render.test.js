// test/office.views.render.test.js — Office v1 Classic views render: the library (documents +
// templates + create forms), the Docs editor page (vendored Vditor wiring: local assets only,
// mount point, textarea fallback) and the print view (rendered rich HTML in the sheet).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';

process.env.DATABASE_URL = 'mysql://root:rank' + 'hub@127.0.0.1:3307/rankhub_test_office';
process.env.NODE_ENV = 'test';
const views = [path.resolve('views')];
const base = { project: { id: 2 }, query: {}, asset: (s) => s, tool: { title: 'Office', slug: 'documents', inputs: [] }, toolPath: () => '/office/documents', toolkit: { key: 'office', slug: 'office' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };
const doc = { id: 7, title: 'Welcome letter', content: '# Hello\n\nWelcome **aboard**.', is_template: false, job_id: 3, contact_id: null, job_label: '26-9-Test · Pat Customer', contact_label: '', updated_label: '2026-12-18 09:00' };
const tpl = { id: 9, title: 'Scope template', is_template: true, updated_label: '2026-12-17 09:00', job_label: '', contact_label: '' };

test('library: documents, templates, create + search forms render', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/office-documents.ejs'), { ...base, vm: { state: 'ok', extra: { rows: [doc], templates: [tpl], search: '' } } }, { views });
  assert.match(html, /Welcome letter/, 'document row');
  assert.match(html, /Scope template/, 'template row');
  assert.match(html, /name="action" value="create-from-template"/, 'create from template form');
  assert.match(html, /26-9-Test/, 'linked job label shows');
  assert.match(html, /\/ros\/office\?project=2/, 'Open in ROS link');
});

test('editor: Vditor mount, local vendor assets only, save form carries the document once', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/office-document.ejs'), { ...base, vm: { state: 'ok', extra: { doc, jobs: [{ id: 3, label: '26-9-Test · Pat Customer' }], contacts: [], content_max: 8000 } } }, { views });
  assert.match(html, /id="office-doc-editor"/, 'Docs editor mount point');
  assert.match(html, /id="office-doc-text"/, 'textarea fallback stays in the form');
  assert.match(html, /\/static\/vendor\/vditor\/dist\/index\.min\.js/, 'vendored Vditor script');
  assert.match(html, /\/static\/office-editor\.js/, 'shared editor client');
  assert.ok(!/unpkg|cdn\.|jsdelivr/.test(html), 'no CDN reference anywhere on the page');
  assert.match(html, /name="action" value="save-as-template"/, 'save as template action');
});

test('view: the sheet carries the rendered rich HTML and the print wiring', async () => {
  const { richToHtml } = await import('../src/field/rich-text.js');
  const html = await ejs.renderFile(path.resolve('views/tools/office-document-view.ejs'), { ...base, vm: { state: 'ok', extra: { doc, html: richToHtml(doc.content) } } }, { views });
  assert.match(html, /office-sheet/, 'print sheet');
  assert.match(html, /<h2 class="rt-h rt-h1">Hello<\/h2>/, 'heading rendered by the rich renderer');
  assert.match(html, /data-office-print/, 'print button wired by office-editor.js');
  assert.match(html, /office-print\.css/, 'print stylesheet');
});
