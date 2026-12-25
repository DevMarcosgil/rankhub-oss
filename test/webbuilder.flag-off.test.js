// Website Builder WB-2 — flag-off contract (WEBSITE_BUILDER unset): the
// toolkit does not exist in the catalog, no handler is registered, and the
// business surfaces are untouched. Mirrors the netlife flag-off test shape.
// Run alone: node scripts/quiet.mjs -- node --test test/sites.flag-off.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.WEBSITE_BUILDER;
const { config } = await import('../src/config.js');
const { TOOLKITS, allTools } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { sitesEnabled } = await import('../src/ros/sites-plugin.js');

test('flag off: config, toolkit, handlers and routes all absent', () => {
  assert.equal(config.websites?.enabled, false);
  assert.equal(sitesEnabled(), false);
  assert.ok(!TOOLKITS.some((t) => t.key === 'sites'), 'no sites toolkit in the catalog');
  assert.ok(!allTools().some((t) => String(t.key || '').startsWith('sites')), 'no sites tools in allTools()');
  for (const slug of ['list', 'get', 'create_from_template', 'update_page', 'apply_edit', 'publish', 'undo', 'redo', 'history', 'restore_version']) {
    assert.equal(getTool(`sites/${slug}`), null, `sites/${slug} must not be registered while the flag is off`);
  }
});

test('flag off: business toolkits are exactly as before (372 catalog tools)', () => {
  // 372 = the flag-off catalog count on origin/main 8b0cbcc41 (was 370 on Dec 20;
  // +2 = field/proposal-trash in 635a01ba8 and harness/profile-update in 1a22fd431;
  // STUDY_FIRST in 1408fef77 is nested under WEBSITE_BUILDER and adds 0 flag-off),
  // matching test/netlife.flag-off.test.js.
  assert.equal(allTools().length, 372);
});
