// test/field.job-panel-autosave.render.test.js — Roofr L5 RX-w1-31 (panel autosave), no database: the job page markup
// and the client script as text; the script also runs against an empty page. The Overview form's own autosave is
// covered by field.job-autosave.render.test.js; this file covers the Insurance claim form and the Custom fields form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const jobView = fs.readFileSync('views/tools/field-job.ejs', 'utf8');
const insView = fs.readFileSync('views/tools/field-job-insurance.ejs', 'utf8');
const js = fs.readFileSync('public/field-job-panel-autosave.js', 'utf8');

test('RX-w1-31 the claim form is marked for panel autosave only when the login may edit, with a status line and the script', () => {
  assert.ok(insView.includes("<% if (canEdit) { %> data-panel-autosave<% } %>"), 'claim form marked when editable');
  assert.ok(insView.includes('data-panel-autosave-status') && insView.includes('aria-live="polite"'), 'status line');
  assert.ok(insView.includes("asset('/static/field-job-panel-autosave.js')"), 'script');
  assert.ok(insView.includes("<button class=\"btn\" type=\"submit\"><%= tr('Save claim') %></button>"), 'Save claim button kept');
});

test('RX-w1-31 the claim payment and credit forms are never marked (money actions with idempotency keys)', () => {
  const marked = insView.split('data-panel-autosave<%').length - 1;
  assert.equal(marked, 1, 'exactly one form is marked in the insurance view');
  for (const action of ['record-claim-payment', 'credit-claim']) {
    const at = insView.indexOf(`hidden('${action}')`);
    assert.ok(at > 0, `${action} form exists`);
    assert.ok(!insView.slice(Math.max(0, at - 200), at).includes('data-panel-autosave'), `${action} form is not marked`);
  }
});

test('RX-w1-31 the custom fields form is marked with its own gate, a status line and the script; Save fields stays', () => {
  assert.ok(jobView.includes('const panelAutosaveOn = P.jobs_edit && !trashed && !j.archived_at'), 'gate matches the details autosave gate');
  assert.ok(jobView.includes('<% if (panelAutosaveOn) { %> data-panel-autosave<% } %>'), 'custom form marked');
  assert.ok(jobView.includes('data-panel-autosave-status'), 'status line');
  assert.ok(jobView.includes("asset('/static/field-job-panel-autosave.js')"), 'script');
  assert.ok(jobView.includes("<button class=\"btn\" type=\"submit\"><%= bt('Save fields') %></button>"), 'Save fields button kept');
});

test('RX-w1-31 the script posts the whole form to its own action as format=json after a pause, with the three messages', () => {
  assert.ok(js.includes('Saving\u2026') && js.includes('Changes auto-saved') && js.includes('Not saved: '));
  assert.ok(js.includes('1500'), 'debounce');
  assert.ok(js.includes('format=json'), 'json post');
  assert.ok(js.includes('new FormData(form)'), 'the whole form, exactly what the Save button sends');
  assert.ok(js.includes('Your edits are still on this page'), 'an error keeps the user text');
  assert.ok(js.includes('vm.result') && js.includes('revision'), 'the new revision is read back and written into the form');
  assert.ok(js.includes("addEventListener('submit'") && js.includes('form.submit()'), 'the Save button waits for a save in flight, then submits');
  assert.ok(!js.includes('innerHTML'), 'text only, never HTML');
});

test('RX-w1-31 the script does nothing, and throws nothing, on a page with no marked form', () => {
  const doc = { querySelectorAll: () => [] };
  const win = { fetch() {}, FormData: class {}, URLSearchParams, Promise, addEventListener() { assert.fail('no listeners without a marked form'); } };
  vm.runInNewContext(js, { document: doc, window: win });
});
