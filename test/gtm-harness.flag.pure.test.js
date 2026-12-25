// test/gtm-harness.flag.pure.test.js — GTM_HARNESS flag discipline
// (pure: reads the IA catalog + source files only; the "on" case runs in
// a child process because config is read at import time). Written
// failing-first with the feature: with the flag off, the GTM Harness
// must be invisible — no catalog entry, conditional loaders only, and
// the flag carried opt-in (never FEATURES_ON) in deploy.py.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

delete process.env.GTM_HARNESS;
const { TOOLKITS } = await import('../src/ia.js');
const { config } = await import('../src/config.js');

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

function growSlugs(toolkits) {
  const grow = toolkits.find((t) => t.key === 'grow');
  return grow.sections.flatMap((s) => s.tools.map((t) => t.slug));
}

test('flag off (default): no gtm-harness entry anywhere in the catalog', () => {
  assert.equal(config.gtmHarness, false);
  assert.equal(growSlugs(TOOLKITS).includes('gtm-harness'), false);
  const allSlugs = TOOLKITS.flatMap((t) => t.sections.flatMap((s) => s.tools.map((x) => `${t.key}/${x.slug}`)));
  assert.equal(allSlugs.includes('grow/gtm-harness'), false);
  assert.equal(allSlugs.includes('apps/gtm-harness'), false);
});

test('loader: src/tools/index.js imports the handler only under the flag', () => {
  assert.match(read('../src/tools/index.js'), /if \(config\.gtmHarness\) await import\('\.\/gtm-harness\.js'\)/);
});

test('config: GTM_HARNESS is a strict opt-in read', () => {
  assert.match(read('../src/config.js'), /gtmHarness: env\.GTM_HARNESS === '1'/);
});

test('deploy.py: GTM_HARNESS is carried in FEATURES_OPT_IN, never FEATURES_ON', () => {
  const deploy = read('../scripts/deploy.py');
  const onBlock = deploy.slice(deploy.indexOf('FEATURES_ON = ('), deploy.indexOf('FEATURES_OPT_IN = ('));
  const optInBlock = deploy.slice(deploy.indexOf('FEATURES_OPT_IN = ('));
  assert.equal(onBlock.includes("'GTM_HARNESS'"), false, 'GTM_HARNESS must never ride FEATURES_ON');
  assert.ok(optInBlock.includes("'GTM_HARNESS'"), 'GTM_HARNESS must be carried in FEATURES_OPT_IN');
});

test('ROS: the routes mount only under the flag, and the scope policy names the route', () => {
  assert.match(read('../src/ros/gtm-harness-routes.js'), /if \(!config\.gtmHarness\) return;/);
  assert.match(read('../src/ros/territory-routes.js'), /mountGtmHarness\(app,\s*preHandler\)/);
  const scope = read('../src/ros/ros-request-scope.js');
  assert.match(scope, /\/ros\/grow\/gtm-harness/);
});

test('flag on: the child process sees the catalog entry under Apps (the merged home), not Grow', () => {
  // Factory × GTM merge (Dec 24, 2026): the tile moved from Grow to the
  // Apps toolkit beside apps/factory; grow/gtm-harness is an alias key.
  const script = `
    const { TOOLKITS } = await import('./src/ia.js');
    const slugsOf = (key) => TOOLKITS.find((t) => t.key === key).sections.flatMap((s) => s.tools.map((t) => t.slug));
    console.log(JSON.stringify({ apps: slugsOf('apps').includes('gtm-harness'), grow: slugsOf('grow').includes('gtm-harness') }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, GTM_HARNESS: '1' },
    encoding: 'utf8',
  });
  const seen = JSON.parse(out.trim());
  assert.equal(seen.apps, true, 'the tile lives in the Apps toolkit when the flag is on');
  assert.equal(seen.grow, false, 'no separate GTM entry remains in Grow');
});
