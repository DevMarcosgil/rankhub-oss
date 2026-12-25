// test/field.editor-zoom.test.js — Roofr L3 RX-w3-36: the zoom ladder (pure) and the control on the proposal / template editors. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity } from '../src/i18n.js';
import path from 'node:path';
import fs from 'node:fs';
import ejs from 'ejs';
import { ZOOM_STEPS, clampZoom, nextZoom, prevZoom, resetZoom, zoomKeyAction, applyZoomAction } from '../public/field-zoom-steps.js';

test('zoom ladder: next and prev walk the steps and stop at the ends', () => {
  assert.deepEqual([...ZOOM_STEPS], [50, 75, 90, 100, 110, 125, 150, 200]);
  assert.equal(nextZoom(100), 110);
  assert.equal(prevZoom(100), 90);
  assert.equal(nextZoom(200), 200);
  assert.equal(prevZoom(50), 50);
  let v = 50; const up = [v]; while (nextZoom(v) !== v) { v = nextZoom(v); up.push(v); }
  assert.deepEqual(up, [...ZOOM_STEPS]);
});
test('zoom clamp: junk and stored strings snap to a step, junk is 100, reset is 100', () => {
  assert.equal(clampZoom('125'), 125);
  assert.equal(clampZoom(120), 125);
  assert.equal(clampZoom(9999), 200);
  assert.equal(clampZoom(-5), 50);
  for (const j of [null, undefined, 'abc', NaN, {}]) assert.equal(clampZoom(j), j === null ? 50 : 100, String(j));
  assert.equal(resetZoom(), 100);
  assert.equal(nextZoom('abc'), 110);
});
test('zoom keys: Ctrl/Cmd with = + - 0 only; plain keys and Alt combos are left to the browser', () => {
  assert.equal(zoomKeyAction({ ctrlKey: true, key: '=' }), 'in');
  assert.equal(zoomKeyAction({ metaKey: true, key: '+' }), 'in');
  assert.equal(zoomKeyAction({ ctrlKey: true, key: '-' }), 'out');
  assert.equal(zoomKeyAction({ metaKey: true, key: '0' }), 'reset');
  assert.equal(zoomKeyAction({ key: '=' }), null);
  assert.equal(zoomKeyAction({ ctrlKey: true, altKey: true, key: '=' }), null);
  assert.equal(zoomKeyAction({ ctrlKey: true, key: 'a' }), null);
  assert.equal(zoomKeyAction(null), null);
  assert.equal(applyZoomAction(150, 'out'), 125);
  assert.equal(applyZoomAction(150, 'reset'), 100);
  assert.equal(applyZoomAction(150, 'nope'), 150);
});
test('RX-w3-36 the zoom bar renders − 100% + and loads the module script', async () => {
  const html = await ejs.renderFile(path.resolve('views/partials/field-zoom-bar.ejs'), { tr: identity, asset: (x) => x }, { views: [path.resolve('views')] });
  assert.match(html, /data-zoom-out[^>]*>−</);
  assert.match(html, /data-zoom-reset[^>]*>100%</);
  assert.match(html, /data-zoom-in[^>]*>\+</);
  assert.match(html, /<script type="module" src="\/static\/field-zoom\.js"><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*src=)[^>]*>/, 'no inline script (CSP)');
});
test('RX-w3-36 the proposal editor and the template editor wrap their document in the zoom canvas', () => {
  for (const f of ['views/tools/field-proposal.ejs', 'views/tools/field-templates.ejs']) {
    const src = fs.readFileSync(f, 'utf8');
    assert.match(src, /include\('\.\.\/partials\/field-zoom-bar\.ejs'\)/, f);
    assert.match(src, /<div data-zoom-canvas>/, f);
  }
  const js = fs.readFileSync('public/field-zoom.js', 'utf8');
  assert.match(js, /from '\.\/field-zoom-steps\.js'/);
  assert.match(js, /try \{[^}]*localStorage/, 'storage wrapped in try/catch');
});
