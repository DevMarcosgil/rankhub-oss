import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSafeQaProject,
  auditHtmlResponse,
  verifyMigrationLedger,
  runWave1SmokeSuite,
} from '../scripts/wave1-deploy-qa.mjs';

test('W1-01: QA harness blocks all real company projects (1, 2, 4, 6, 20, 21) and allows dummy Project 22', () => {
  for (const forbidden of [1, 2, 4, 6, 20, 21]) {
    assert.throws(() => assertSafeQaProject(forbidden), /forbidden_real_project/);
  }
  assert.equal(assertSafeQaProject(22), 22);
});

test('W1-02: HTML auditor catches 500s, WSG leaks, wrong Beattyville address, and inline JS', () => {
  const bad = auditHtmlResponse({
    routePath: '/library',
    status: 500,
    html: '<div onclick="foo()">Legacy Services Group at 3900 Sample Drive</div>',
    requiredMarkers: ['rh-mobile-shell'],
  });
  assert.equal(bad.ok, false);
  const codes = bad.issues.map((i) => i.code);
  assert.ok(codes.includes('http_5xx'));
  assert.ok(codes.includes('wsg_leak'));
  assert.ok(codes.includes('wrong_beattyville_address'));
  assert.ok(codes.includes('inline_js_handler'));
  assert.ok(codes.includes('missing_marker'));
});

test('W1-03: Migration ledger verifies Packs A, B, C + 715 + 717 are present', () => {
  const full = verifyMigrationLedger([
    '650_a.sql', '651_a.sql', '652_a.sql', '653_a.sql',
    '660_b.sql', '661_b.sql', '662_b.sql',
    '670_c.sql', '671_c.sql', '672_c.sql',
    '715_seo_fix_engine.sql', '717_building_components.sql',
  ]);
  assert.equal(full.ok, true);
  assert.equal(full.missing.length, 0);

  const partial = verifyMigrationLedger(['650_a.sql', '715_seo_fix_engine.sql']);
  assert.equal(partial.ok, false);
  assert.ok(partial.missing.includes('717'));
});

test('W1-04: Smoke suite passes all 9 Classic + ROS routes against clean mock server on Project 22', async () => {
  const res = await runWave1SmokeSuite({
    baseUrl: 'https://ops.example.com',
    projectId: 22,
    fetchImpl: async () => ({
      status: 200,
      text: async () => '<main class="rh-mobile-shell"><h2>Needs Attention</h2></main>',
    }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.checkedCount, 9);
  assert.equal(res.failedCount, 0);
});
