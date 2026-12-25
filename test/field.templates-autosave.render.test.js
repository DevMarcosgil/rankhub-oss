// test/field.templates-autosave.render.test.js — Roofr L3 RX-w3-35, no database: the template editor page and the client script.
// Pure: reads the view, the route and the script as text; runs the script against an empty page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const view = fs.readFileSync('views/tools/field-templates.ejs', 'utf8');
const js = fs.readFileSync('public/field-template-autosave.js', 'utf8');
const routes = fs.readFileSync('src/routes/proposals.js', 'utf8');

test('RX-w3-35 the template page has the status line, the script, the section marks and every Save button', () => {
  assert.ok(view.includes('data-tpl-autosave-status') && view.includes('role="status"') && view.includes('aria-live="polite"'), 'status line');
  assert.ok(view.includes('/field/templates/<%= t.id %>/autosave?project=<%= pid %>'), 'autosave url');
  assert.ok(view.includes("asset('/static/field-template-autosave.js')"), 'script');
  for (const s of ['details', 'option', 'items']) assert.ok(view.includes(`data-tpl-autosave="${s}"`), `${s} form marked`);
  assert.ok(view.includes('data-autosave-title'), 'the name is saved on its own');
  for (const btn of ['Save template', 'Save items', "<%= tr('Save') %> <%= o.label %>", 'Rename', 'Duplicate this template', 'Create template']) assert.ok(view.includes(btn), `${btn} button kept`);
  assert.equal((view.match(/data-tpl-autosave="/g) || []).length, 3, 'only details, option and items; creating things is never autosaved');
});

test('RX-w3-35 the script saves a changed section after a pause, shows the three messages, keeps the text and the revision, and never creates', () => {
  assert.ok(js.includes('Saving…') && js.includes('Changes auto-saved') && js.includes('Not saved: '));
  assert.ok(js.includes('1500'), 'debounce');
  assert.ok(js.includes("querySelectorAll('input[name=revision]')"), 'the newest revision is copied into every form');
  assert.ok(js.includes('Your edits are still on this page'), 'an error keeps the user text');
  assert.ok(js.includes("section: 'title'") && js.includes('data-autosave-title'));
  assert.ok(js.includes("addEventListener('submit'") && js.includes('form.submit()'), 'the Save button waits for a save in flight, then submits');
  assert.ok(!js.includes("'create'") && !js.includes("'duplicate'") && !js.includes("'archive'"));
  assert.ok(!js.includes('innerHTML'), 'text only, never HTML');
});

test('RX-w3-35 the script does nothing, and throws nothing, on a page with no status element', () => {
  const doc = { querySelector: () => null, querySelectorAll: () => [] };
  const win = { fetch() {}, URLSearchParams, FormData: function () {}, Promise, addEventListener() { assert.fail('no listeners without the status element'); } };
  vm.runInNewContext(js, { document: doc, window: win });
});

test('RX-w3-35 the route lists exactly four sections and checks the permission before it reads the section', () => {
  const block = routes.slice(routes.indexOf('const TEMPLATE_SECTIONS'), routes.indexOf("app.get('/field/proposal/:id/proposal.pdf'"));
  assert.deepEqual([...block.matchAll(/^ {4}(title|details|option|items):/gm)].map(m => m[1]), ['title', 'details', 'option', 'items']);
  assert.ok(block.indexOf("can(scope, 'money.edit')") < block.indexOf('body.section'), 'money.edit first');
  assert.ok(block.includes('Object.hasOwn(TEMPLATE_SECTIONS, body.section)'), 'an inherited name such as constructor is not a section');
});
