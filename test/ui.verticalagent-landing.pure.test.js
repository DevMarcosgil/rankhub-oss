// Batch 5 (classic crawl fixes, 2026-12-20): the public /verticalagent landing
// rendered UNSTYLED (renderVerticalLanding called reply.view with no layout,
// so the pack-d fragment shipped with no document shell and never loaded
// pack-d.css) and carried the dead $0/$49/$149 ladder on both render paths.
// The Dec 23, 2026 app-only model governs (superseding the Dec 22
// open-source pivot and the Dec 16 rental model): hosted is $37/mo, bring
// your own AI, marketplace takes 5%; the self-hosted free tier display is
// held with the open-source release.
// TRUE_PLAN_BUNDLE / PLANS stay untouched (billing + entitlement data); only
// the landing DISPLAY changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildBlueprintLandingModel } from '../src/launch/phase1-pilot.js';

const mount = readFileSync(new URL('../src/launch/mount-pack-d.js', import.meta.url), 'utf8');
const partial = readFileSync(new URL('../views/partials/pack-d-landing.ejs', import.meta.url), 'utf8');

test('fallback landing model carries the app-only model, not the dead ladder', () => {
  const model = buildBlueprintLandingModel();
  const prices = model.plans.map((p) => p.monthly_price_cents);
  assert.deepEqual(prices, [3700], 'hosted $37 only — no free self-host tier');
  const blob = JSON.stringify(model);
  assert.ok(!/4900|14900/.test(blob), 'no $49/$149 anywhere in the landing model');
  assert.ok(!/Free \/ Pro/.test(blob), 'no Free/Pro/Agency footnote');
  assert.ok(!/self[ -]?host|AGPL|open[ -]source/i.test(blob), 'no held open-source offer');
  assert.ok(/5%/.test(blob), 'marketplace 5% is stated');
});

test('fallback render uses the public layout and the view loads pack-d.css', () => {
  assert.match(mount, /pack-d-landing\.ejs'[^)]*layout:\s*'layout-public\.ejs'/,
    'fallback reply.view must pass the public layout');
  assert.match(partial, /pack-d\.css/, 'the partial links its own stylesheet (api-docs.ejs pattern)');
});

test('flagged landing path renders the current tiers, not PLANS free/pro/agency', () => {
  assert.ok(!mount.includes("['free', 'pro', 'agency'].map"), 'the PLANS ladder map is gone from the landing render');
  assert.ok(!mount.includes("code: 'self'"), 'no self-hosted tier in the landing render');
  assert.match(mount, /price:\s*37/, 'hosted $37');
});
