// GTM Executors Phase 1 — flag discipline (pure: source reads only).
// GTM_RUNNERS ships dark: default off, opt-in carry in deploy.py, and
// both shells gate the runner actions + payload on it. The DNC scrub is
// the opposite: NO flag anywhere near it — it is part of the send path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

delete process.env.GTM_RUNNERS;
const { config } = await import('../src/config.js');
const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('flag off (default): config.gtmRunners is false and the read is a strict opt-in', () => {
  assert.equal(config.gtmRunners, false);
  assert.match(read('../src/config.js'), /gtmRunners: env\.GTM_RUNNERS === '1'/);
});

test('deploy.py: GTM_RUNNERS is carried in FEATURES_OPT_IN, never FEATURES_ON', () => {
  const deploy = read('../scripts/deploy.py');
  const onBlock = deploy.slice(deploy.indexOf('FEATURES_ON = ('), deploy.indexOf('FEATURES_OPT_IN = ('));
  const optInBlock = deploy.slice(deploy.indexOf('FEATURES_OPT_IN = ('));
  assert.equal(onBlock.includes("'GTM_RUNNERS'"), false, 'GTM_RUNNERS must never ride FEATURES_ON');
  assert.ok(optInBlock.includes("'GTM_RUNNERS'"), 'GTM_RUNNERS must be carried in FEATURES_OPT_IN');
});

test('both shells gate the runner surface on the flag', () => {
  assert.match(read('../src/tools/gtm-harness.js'), /config\.gtmRunners && action === 'attach-runner'/);
  assert.match(read('../src/tools/gtm-harness.js'), /config\.gtmRunners\) detail\.runners/);
  assert.match(read('../src/ros/gtm-harness-routes.js'), /config\.gtmRunners && act === 'attach-runner'/);
  assert.match(read('../src/ros/gtm-harness-routes.js'), /config\.gtmRunners\) detail\.runners/);
});

test('the DNC scrub has no flag: dnc.js never reads one, and eligibility calls the scrub unconditionally', () => {
  assert.equal(read('../src/crm/dnc.js').includes('GTM_RUNNERS'), false);
  assert.equal(read('../src/crm/dnc-rules.js').includes('config'), false);
  const messaging = read('../src/crm/messaging.js');
  assert.match(messaging, /await scrubSend\(db, scope, \{ contactId, channel, destination, now/);
});
