// GTM Executors Phase 3 — flag discipline (pure: source reads only).
// GTM_RUNNERS ships dark (Phase 1): with the flag off, the Phase 3 tool
// actions (run-drafter / run-watcher) must not dispatch in either shell
// and the campaign detail must not gain the drafts payload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

delete process.env.GTM_RUNNERS;
const { config } = await import('../src/config.js');
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('flag off (default): config.gtmRunners is false', () => {
  assert.equal(config.gtmRunners, false);
});

test('Classic tool: run-drafter and run-watcher dispatch only behind the flag', () => {
  const src = read('../src/tools/gtm-harness.js');
  assert.match(src, /config\.gtmRunners && action === 'run-drafter'/);
  assert.match(src, /config\.gtmRunners && action === 'run-watcher'/);
  // No unguarded dispatch of the new actions anywhere in the file.
  const unguarded = src.split('\n').filter((l) => /action === 'run-(drafter|watcher)'/.test(l) && !l.includes('config.gtmRunners'));
  assert.deepEqual(unguarded, []);
});

test('Classic tool: campaign detail gains drafts only behind the flag', () => {
  assert.match(read('../src/tools/gtm-harness.js'), /config\.gtmRunners\) detail\.drafts/);
});

test('ROS routes: run-drafter and run-watcher dispatch only behind the flag', () => {
  const src = read('../src/ros/gtm-harness-routes.js');
  assert.match(src, /config\.gtmRunners && act === 'run-drafter'/);
  assert.match(src, /config\.gtmRunners && act === 'run-watcher'/);
  const unguarded = src.split('\n').filter((l) => /act === 'run-(drafter|watcher)'/.test(l) && !l.includes('config.gtmRunners'));
  assert.deepEqual(unguarded, []);
});

test('ROS routes: campaign detail gains drafts only behind the flag', () => {
  assert.match(read('../src/ros/gtm-harness-routes.js'), /config\.gtmRunners\) detail\.drafts/);
});

test('both shells consume the frozen Phase 3 backend contracts', () => {
  assert.match(read('../src/tools/gtm-harness.js'), /gtm\/draft-runner\.js/);
  assert.match(read('../src/tools/gtm-harness.js'), /gtm\/watcher\.js/);
  assert.match(read('../src/ros/gtm-harness-routes.js'), /gtm\/draft-runner\.js/);
  assert.match(read('../src/ros/gtm-harness-routes.js'), /gtm\/watcher\.js/);
});
