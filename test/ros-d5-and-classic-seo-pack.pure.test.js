import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MINI_APP_INVENTORY,
  TRADE_PACK_DEFAULTS,
  buildAppShelfViewModel,
  reorderShelfTiles,
} from '../src/ui/app-shelf.js';
import {
  buildAiFixPackMarkdown,
  buildAiFixPackJson,
  computeShareTokenHint6,
} from '../src/seo/ai-fix-pack.js';

test('ROS D5 App Shelf maps roofing pack with Start-Loose ?draft=1 on draft-capable apps and flags gaps honestly', () => {
  const vm = buildAppShelfViewModel({ tradePack: 'roofing', unattachedDrafts: [{ id: 1 }] });
  assert.equal(vm.trade_pack, 'roofing');
  assert.equal(vm.total_tiles, TRADE_PACK_DEFAULTS.roofing.length);
  assert.equal(vm.unattached_drafts_count, 1);

  const measure = vm.pages[0].tiles.find((t) => t.id === 'measure_roof');
  assert.equal(measure.href, '/field/plan?draft=1');

  const photos = vm.pages[0].tiles.find((t) => t.id === 'snap_photos');
  assert.equal(photos.href, '/field/camera');
  assert.equal(photos.gap, 'NO_SHIPPED_DRAFT_STATE_GAP');

  const reordered = reorderShelfTiles(['a', 'b', 'c'], 2, 0);
  assert.deepEqual(reordered, ['c', 'a', 'b']);
  assert.ok(MINI_APP_INVENTORY.length >= 20);
});

test('SEO & GBP AI Fix-Pack enforces brand guardrails, zero WSG, CHAR(6) token hint, and auto_publish false', () => {
  const md = buildAiFixPackMarkdown({
    businessName: 'Acme Roofing',
    domain: 'acmeroofing.example',
    brandKey: 'crr',
    generatedAt: '2026-12-08',
    websiteFixes: [{ priority: 'P1', url: '/roof-repair-richmond-ky', issue: 'Missing H1', current: '—', recommended: 'Roof Repair in Richmond, KY' }],
    gbpFixes: { currentCategory: 'Contractor', recommendedCategory: 'Roofing contractor', missingServices: ['TPO roof repair'] },
  });
  assert.match(md, /# AI Fix Pack — Acme Roofing/);
  assert.match(md, /acmeroofing.example stays frozen/);
  assert.match(md, /Roof Repair in Richmond, KY/);
  assert.doesNotMatch(md, /Legacy Services Group|\bwsg\b/i);

  const json = buildAiFixPackJson({ brandKey: 'cps', shareToken: 'fixpack_998877' });
  assert.equal(json.auto_publish, false);
  assert.equal(json.share_token_hint, '998877');
  assert.match(json.brand_compliance, /Insured · \(555) 010-0100/);
  assert.equal(computeShareTokenHint6('abc'), null);
});
