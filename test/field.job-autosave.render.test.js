// test/field.job-autosave.render.test.js — Roofr L5 RX-w1-31, no database: the job page markup, the route, the store module and the client script.
// Pure: reads the view, the route and the script as text; runs the script against an empty page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const view = fs.readFileSync('views/tools/field-job.ejs', 'utf8');
const js = fs.readFileSync('public/field-job-autosave.js', 'utf8');
const routes = fs.readFileSync('src/routes/proposals.js', 'utf8');
const mod = fs.readFileSync('src/field/job-autosave.js', 'utf8');

test('RX-w1-31 the job page has the status line, the script, the form mark and the Save job button', () => {
  assert.ok(view.includes('data-job-autosave-status') && view.includes('role="status"') && view.includes('aria-live="polite"'), 'status line');
  assert.ok(view.includes('/field/job/<%= j.id %>/autosave?project=<%= pid %>'), 'autosave url');
  assert.ok(view.includes("asset('/static/field-job-autosave.js')"), 'script');
  assert.ok(view.includes('field-job-edit-form"<% if (autosaveOn) { %> data-job-autosave<% } %>'), 'form marked');
  assert.ok(view.includes("<button class=\"btn\" type=\"submit\"><%= bt('Save job') %></button>"), 'Save job submit button kept');
  assert.ok(view.includes('const autosaveOn = P.jobs_edit && !trashed && !j.archived_at'), 'read-only jobs get no autosave');
});

test('RX-w1-31 the script saves edited fields after a pause, shows the three messages, keeps the text and the revision', () => {
  assert.ok(js.includes('Saving…') && js.includes('Changes auto-saved') && js.includes('Not saved: '));
  assert.ok(js.includes('1500'), 'debounce');
  assert.ok(js.includes('Your edits are still on this page'), 'an error keeps the user text');
  assert.ok(js.includes("addEventListener('submit'") && js.includes('form.submit()'), 'the Save job button waits for a save in flight, then submits');
  assert.ok(js.includes('form.elements[n]') && js.includes("p.set('revision'"), 'only edited fields and the revision are sent');
  assert.ok(!js.includes('innerHTML'), 'text only, never HTML');
});

test('RX-w1-31 the script does not autosave status, workflow, Sales Rep or Crew', () => {
  const list = js.slice(js.indexOf('var FIELDS'), js.indexOf('note.hidden'));
  for (const bad of ["'status'", "'workflow_id'", "'sales_rep'", "'crew'", "'revision'"]) assert.ok(!list.includes(bad), `${bad} is not in the autosave list`);
  for (const good of ["'company'", "'type'", "'address'", "'lead_source'", "'squares'", "'price'", "'description'", "'date_completed'"]) assert.ok(list.includes(good), good);
});

test('RX-w1-31 the script does nothing, and throws nothing, on a page with no status element', () => {
  const doc = { querySelector: () => null, querySelectorAll: () => [] };
  const win = { fetch() {}, URLSearchParams, Promise, addEventListener() { assert.fail('no listeners without the status element'); } };
  vm.runInNewContext(js, { document: doc, window: win });
});

test('RX-w1-31 the route and the store module use updateJob, check jobs.edit first, and keep the move fields out', () => {
  const route = routes.slice(routes.indexOf("app.post('/field/job/:id/autosave'"), routes.indexOf("app.get('/field/proposal/:id/proposal.pdf'"));
  assert.ok(route.includes('autosaveJob(scope, req.params.id'), 'route calls the module');
  assert.ok(route.includes('ownedProject('), 'project is owned by the session workspace');
  assert.ok(mod.indexOf("requirePerm(scope, 'jobs.edit'") < mod.indexOf('EXPLICIT_ONLY.filter'), 'jobs.edit first');
  assert.ok(mod.includes('await requirePriceEdit(scope, input)') && mod.includes('updateJob('), 'same price gate and same store call as Save job');
  for (const k of ['status', 'workflow_id', 'sales_rep', 'crew']) assert.ok(mod.includes(`'${k}'`), `${k} is refused`);
  const allowed = mod.slice(mod.indexOf('AUTOSAVE_FIELDS ='), mod.indexOf('\n', mod.indexOf('AUTOSAVE_FIELDS =')));
  for (const k of ['status', 'workflow_id', 'sales_rep', 'crew']) assert.ok(!allowed.includes(`'${k}'`), `${k} is not an autosave field`);
});
