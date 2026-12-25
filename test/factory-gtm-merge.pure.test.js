// Factory × GTM merge (Dec 24, 2026) — pure half: the merged app has
// ONE canonical home. The GTM tool moves from grow/gtm-harness to
// apps/gtm-harness (the App Factory toolkit, beside apps/factory) via
// SLUG_ALIASES, and the policy machinery is alias-safe:
//   - classification is identical under the old and the new key, so the
//     Tier 2 / Tier 3 split Marcos approved for the GTM actions does not
//     move when the tool does;
//   - the owner's live delegation grants (created Dec 24, 2026 naming
//     'grow/gtm-harness') still cover the merged tool — and a grant
//     written under the new key covers a call made under the old one;
//   - the factory gains the 'launch' write at Tier 2 (it creates the
//     campaign INSIDE the workspace, like GTM's own create-campaign);
//   - the IA carries exactly ONE gtm-harness tile, in the Apps toolkit.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.GTM_HARNESS = '1'; // the merged tile is flag-gated, like it was in Grow
const { canonicalKey, findTool, allTools } = await import('../src/ia.js');
const { classifyCall, grantCovers } = await import('../src/harness/policy.js');

test('canonical key: grow/gtm-harness resolves to the merged apps/gtm-harness', () => {
  assert.equal(canonicalKey('grow/gtm-harness'), 'apps/gtm-harness');
  assert.equal(canonicalKey('apps/gtm-harness'), 'apps/gtm-harness');
});

test('IA: exactly one GTM tile, living in the Apps toolkit beside the factory', () => {
  const tiles = allTools().filter((t) => t.slug === 'gtm-harness');
  assert.equal(tiles.length, 1, `expected exactly one gtm-harness tile, got ${tiles.length}`);
  assert.equal(tiles[0].toolkit, 'apps');
  const found = findTool('apps', 'gtm-harness');
  assert.ok(found, 'findTool(apps, gtm-harness) resolves');
  const viaOld = findTool('grow', 'gtm-harness');
  assert.ok(viaOld, 'the old toolkit path still resolves through the alias');
  assert.equal(viaOld.tool.slug, 'gtm-harness');
});

test('classification is alias-stable: old key and new key classify identically', () => {
  for (const action of ['create-campaign', 'run-waterfall', 'run-drafter', 'attach-runner', 'toggle-item']) {
    const a = classifyCall({ tool: 'grow/gtm-harness', action, run: true });
    const b = classifyCall({ tool: 'apps/gtm-harness', action, run: true });
    assert.equal(b.tier, a.tier, `${action}: tier moved across the alias (${a.tier} -> ${b.tier})`);
    assert.equal(b.tier, 2, `${action} stays Tier 2`);
  }
  for (const action of ['override-gate', 'delete-signal', 'draft-send']) {
    const a = classifyCall({ tool: 'grow/gtm-harness', action, run: true });
    const b = classifyCall({ tool: 'apps/gtm-harness', action, run: true });
    assert.equal(b.tier, 3, `${action} stays Tier 3 under the new key`);
    assert.equal(a.tier, 3, `${action} was Tier 3 under the old key`);
  }
});

test('delegation grants are alias-safe in both directions', () => {
  const oldGrant = { classes: [{ tool: 'grow/gtm-harness', actions: ['run-waterfall', 'attach-runner'] }], project_ids: null, max_amount_usd: null, revoked_at: null, expires_at: null };
  const covered = grantCovers(oldGrant, { tool: 'apps/gtm-harness', action: 'run-waterfall', projectId: 2 });
  assert.equal(covered.covered, true, `the Dec 24 grant must still cover the merged tool: ${covered.reason}`);
  const newGrant = { classes: [{ tool: 'apps/gtm-harness', actions: ['run-waterfall'] }], project_ids: null, max_amount_usd: null, revoked_at: null, expires_at: null };
  const reverse = grantCovers(newGrant, { tool: 'grow/gtm-harness', action: 'run-waterfall', projectId: 2 });
  assert.equal(reverse.covered, true, `a grant under the new key covers the old key too: ${reverse.reason}`);
  const other = grantCovers(oldGrant, { tool: 'apps/gtm-harness', action: 'run-probe', projectId: 2 });
  assert.equal(other.covered, false, 'an action outside the grant stays uncovered');
});

test('an owner tier override recorded under the old key still binds the merged tool', () => {
  const policy = { tier_overrides: { 'grow/gtm-harness': 3 } };
  const viaNew = classifyCall({ tool: 'apps/gtm-harness', action: 'run-waterfall', run: true, policy });
  assert.equal(viaNew.tier, 3, `the pre-merge override must not be dropped by the rename: ${viaNew.reason}`);
  assert.equal(viaNew.classified_by, 'owner_override');
  const viaOld = classifyCall({ tool: 'grow/gtm-harness', action: 'run-waterfall', run: true, policy });
  assert.equal(viaOld.tier, 3);
});

test("the factory 'launch' write classifies Tier 2 like GTM's create-campaign", () => {
  const c = classifyCall({ tool: 'apps/factory', action: 'launch', run: true });
  assert.equal(c.tier, 2, `launch must be Tier 2, got ${c.tier} (${c.reason})`);
  const read = classifyCall({ tool: 'apps/factory', action: 'listideas', run: false });
  assert.equal(read.tier, 0);
});
