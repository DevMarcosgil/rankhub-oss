// Parity guard (owner order, Dec 15): the estimator's measure step is RankHub's own MAP editor —
// the same editor file with only its transport changed — because the image tracer's tools on a
// static photo were not the tool the owner measures with ("it now has all the tools but the map
// is static"). These tests fail the moment a tool or command exists in one and not the other, so
// "no feature missing" is checked, not remembered.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const appJs = read('public/field-measure.js');
const estJs = read('public/field-measure-estimator.js');
const appTpl = read('views/tools/field-measure.ejs');
const estTpl = read('views/public/estimate-manual.ejs');

const cmdsOf = (js) => new Set([...js.matchAll(/dataset\.cmd === '([a-z0-9-]+)'/g)].map((m) => m[1]));
// The toolbar is the block from the tools div to the map div in both templates (the app's is
// shared by its two shells; the estimator mirrors it on the homeowner page).
const toolbarOf = (tpl) => tpl.slice(tpl.indexOf('roofr-measure-tools'), tpl.indexOf('id="measure-map"'));
const buttonsOf = (tpl) => ({
  tools: new Set([...tpl.matchAll(/data-tool="([a-z0-9-]+)"/g)].map((m) => m[1])),
  cmds: new Set([...tpl.matchAll(/data-cmd="([a-z0-9-]+)"/g)].map((m) => m[1])),
});

test('the estimator map page carries every toolbar button the app page carries', () => {
  const app = buttonsOf(toolbarOf(appTpl));
  const est = buttonsOf(toolbarOf(estTpl));
  assert.deepEqual(est.tools, app.tools);
  assert.deepEqual(est.cmds, app.cmds);
});

test('the estimator editor handles every command the app editor handles', () => {
  assert.deepEqual(cmdsOf(estJs), cmdsOf(appJs));
});

test('the estimator editor keeps the app editor behaviours: draw, labels, lines, history, snap, draft, pitch', () => {
  for (const token of ['TerraDraw', 'initLabels', 'initLines', 'commitSnapshot', 'snapRingToFacets', 'deriveEdges', 'totalsOf', 'beforeunload', 'applyDraft', 'requestPitch', 'snapshot']) {
    assert.ok(estJs.includes(token), `estimator editor is missing ${token}`);
    assert.ok(appJs.includes(token), `app editor is missing ${token}`);
  }
});

test('the only transport difference is the estimator routes: map route in, measure route out', () => {
  assert.ok(estJs.includes('x.map_url') && estJs.includes('x.poll_url') && estJs.includes('request_key'));
  assert.ok(!estJs.includes('fetch(`/field/measure'), 'estimator editor must not call the signed-in measure route');
  assert.ok(!estJs.includes('csrf'), 'the public page has no CSRF token to send');
  assert.ok(appJs.includes('/field/measure'));
});

// The Dec 18 lesson: the estimator importmap named vendor files that do not exist
// (maplibre-gl.js for maplibre-gl.mjs, terra-draw.js for terra-draw.module.js), so the
// module never loaded and the public map was a blank box while every markup parity
// test passed. The importmap is part of the parity surface: same libraries, same files.
const vendorImportsOf = (tpl) => {
  const block = tpl.slice(tpl.indexOf('importmap'), tpl.indexOf('</script>', tpl.indexOf('importmap')));
  return new Set([...block.matchAll(/\/static\/vendor\/[A-Za-z0-9_.-]+/g)].map((m) => m[0]));
};

test('the estimator page imports the same vendor library files as the app page, and they exist', () => {
  const app = vendorImportsOf(appTpl);
  const est = vendorImportsOf(estTpl);
  assert.ok(app.size >= 3, 'app template importmap not found');
  assert.deepEqual(est, app);
  for (const p of est) assert.ok(fs.existsSync(new URL(`../public${p.slice('/static'.length)}`, import.meta.url)), `missing vendor file ${p}`);
});
