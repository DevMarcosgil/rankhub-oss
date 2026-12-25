// Net Life Stage NL-A — flag-off contract (NET_LIFE unset): the toolkit does
// not exist in the catalog, no handler is registered, and business surfaces
// are untouched. Mirrors the harness.*-flag-off test shape.
// Run alone: node scripts/quiet.mjs -- node --test test/netlife.flag-off.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.NET_LIFE;
const { config } = await import('../src/config.js');
const { TOOLKITS, allTools } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { netLifeEnabled } = await import('../src/ros/net-life-plugin.js');

test('flag off: config, toolkit, handlers and routes all absent', () => {
  assert.equal(config.netlife?.enabled, false);
  assert.equal(netLifeEnabled(), false);
  assert.ok(!TOOLKITS.some((t) => t.key === 'netlife'), 'no netlife toolkit in the catalog');
  assert.ok(!allTools().some((t) => String(t.key || '').startsWith('netlife')), 'no netlife tools in allTools()');
  for (const slug of ['summary', 'net-worth', 'debt-plan', 'goals', 'budget-status', 'habits-today', 'wheel', 'health-today', 'commitments-due', 'subscriptions', 'log-habit', 'log-health', 'log-transaction', 'add-todo', 'complete-todo', 'wheel-rate']) {
    assert.equal(getTool(`netlife/${slug}`), null, `netlife/${slug} must not be registered while the flag is off`);
  }
});

test('flag off: business toolkits are exactly as before (372 catalog tools)', () => {
  // 372 = canonical flag-off catalog count on origin/main 8b0cbcc41 (matches
  // test/webbuilder.flag-off.test.js: includes batch-7 registrations from
  // 46f6d1f80 plus field/proposal-trash in 635a01ba8 and harness/profile-update
  // in 1a22fd431; no netlife tools leak flag-off).
  assert.equal(allTools().length, 372);
});
