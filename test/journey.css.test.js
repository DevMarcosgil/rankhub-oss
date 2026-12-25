import { identity as tr } from '../src/i18n.js';
// test/journey.css.test.js: the journey block uses tokens only, keeps taps >= 24px and never forces width past a phone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ejs from 'ejs';
import { strayHex } from './css.tokens.test.js';
import { stepperOf } from '../src/journey.js';

const root = path.resolve(import.meta.dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');
const block = css.slice(css.indexOf('/* journey */'));

test('journey CSS block exists, has no colour literal and no fixed width over 358px', () => {
  assert.ok(css.includes('/* journey */'));
  assert.deepEqual(strayHex(block), []);
  for (const m of block.matchAll(/(?<![-\w])(?:min-)?width:\s*(\d+)px/g)) assert.ok(Number(m[1]) <= 358, `width ${m[1]}px`);
});
test('tap targets: every journey button rule has min-height >= 24px', () => {
  const rules = [...block.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(([, sel]) => /journey-btn|today-row a\.btn|\.today-head \.btn/.test(sel));
  assert.ok(rules.length >= 1);
  for (const [, sel, body] of rules) { const h = body.match(/min-height:\s*(\d+)px/); assert.ok(h && Number(h[1]) >= 24, sel.trim()); }
});
test('the stepper has a one-line phone form and marks the current step', async () => {
  const file = path.join(root, 'views/partials/journey-stepper.ejs');
  const html = await ejs.renderFile(file, { tr, stepper: stepperOf('scheduled') });
  assert.match(html, /class="journey-stepper"/);
  assert.match(html, /aria-current="step"[^>]*>Scheduled/);
  assert.match(html, /class="journey-compact">Step 6 of 12: Scheduled/);
  assert.match(await ejs.renderFile(file, { tr, stepper: stepperOf('lost') }), /journey-compact">Lost/);
  assert.equal((await ejs.renderFile(file, { tr, stepper: null })).trim(), '', 'nothing but whitespace when there is no step');
});
