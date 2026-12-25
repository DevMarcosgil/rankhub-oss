// Parity guard (owner order, Dec 15): the estimator's tracer is RankHub's own image tracer — the same
// editor file with only its save transport changed. These tests fail the moment a tool, mode or
// interaction exists in one and not the other, so "no feature missing" is checked, not remembered.
// The estimator page itself now renders the MAP editor (the owner's correction the same day: the
// tracer's tools on a static photo were not the tool he measures with); the map template parity is
// guarded by field.estimator-map.pure.test.js. The tracer file pair stays guarded here because the
// /trace route and its editor remain live surface.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const appJs = read('public/field-measure-image.js');
const estJs = read('public/field-measure-image-estimator.js');
const appTpl = read('views/tools/field-measure.ejs');
const estTpl = read('views/public/estimate-manual.ejs');

const actionsOf = (js) => {
  const out = new Set([...js.matchAll(/a === '([a-z0-9-]+)'/g)].map((m) => m[1]));
  for (const m of js.matchAll(/\[((?:'[a-z0-9-]+',?\s*)+)\]\.includes\(a\)/g)) for (const q of m[1].matchAll(/'([a-z0-9-]+)'/g)) out.add(q[1]);
  return out;
};
const buttonsOf = (tpl) => new Set([...tpl.matchAll(/data-img="([a-z0-9-]+)"/g)].map((m) => m[1]));

test('the estimator tracer handles every action the app tracer handles', () => {
  assert.deepEqual(actionsOf(estJs), actionsOf(appJs));
});

test('the app tracer toolbar buttons are all handled by the editor logic', () => {
  // Every toolbar button is handled by the script; restore/discard are handled too but are rendered
  // by the script itself when a browser stash exists, so they are not template buttons.
  const handled = actionsOf(appJs);
  for (const b of buttonsOf(appTpl)) assert.ok(handled.has(b), `button ${b} is not handled`);
  assert.deepEqual([...handled].filter((a) => !buttonsOf(appTpl).has(a)).sort(), ['discard', 'restore']);
});

test('the estimator tracer keeps the app editor behaviours: edges, stash, snap, view rotation', () => {
  for (const token of ['deriveEdges', 'localStorage', 'snapOn', 'viewDeg', 'edgeTypes', 'layerFacets', 'structureNames', 'beforeunload']) {
    assert.ok(estJs.includes(token), `estimator tracer is missing ${token}`);
    assert.ok(appJs.includes(token), `app tracer is missing ${token}`);
  }
});

test('the only transport difference is the save: estimator route in, measure route out', () => {
  assert.ok(estJs.includes('x.save_url') && estJs.includes('request_key'));
  assert.ok(!estJs.includes("action: 'image-save'"));
  assert.ok(appJs.includes("action: 'image-save'"));
});
