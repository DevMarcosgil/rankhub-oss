import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  INTERIOR_LINE_LIBRARY_15,
  compileScopeChecklistToQuantities,
  routePhotoRoutine,
  renderProposalTemplate,
  priceProposalLines,
  evaluateUnopenedNudge,
  executeProposalSignoff,
} from '../src/proposals/proposal-covers-engine.js';

test('15-line interior library seeds NULL costs and manual tape measurement', () => {
  assert.equal(INTERIOR_LINE_LIBRARY_15.length, 15);
  assert.ok(INTERIOR_LINE_LIBRARY_15.every((l) => l.unit_cost_cents === null));
  assert.ok(INTERIOR_LINE_LIBRARY_15.every((l) => l.manual_tape_measurement === true));
});

test('Scope checklist auto-doubles both-sides wall lines and preserves provisional ticks', () => {
  const res = compileScopeChecklistToQuantities([
    { item_key: 'drywall_hang', quantity: 100, both_sides: true, provisional: true },
    { item_key: 'demo_prep', quantity: 50, both_sides: true },
  ], 6);
  const drywall = res.lines.find((l) => l.item_key === 'drywall_hang');
  const demo = res.lines.find((l) => l.item_key === 'demo_prep');
  assert.equal(drywall.effective_quantity, 200);
  assert.equal(drywall.provisional, true);
  assert.equal(demo.effective_quantity, 50);
  assert.equal(res.photo_count, 6);
});

test('Photo routine routes damage_closeup to report and preserves before/after pairs', () => {
  const routed = routePhotoRoutine([
    { shot_type: 'wide_in', phase: 'before', pair_group: 'room1', photo_ref: 'p1.jpg' },
    { shot_type: 'damage_closeup', phase: 'before', pair_group: 'dmg1', photo_ref: 'p2.jpg' },
  ]);
  assert.equal(routed.proposal_photos.length, 1);
  assert.equal(routed.report_damage_photos.length, 1);
  assert.equal(routed.report_damage_photos[0].pair_group, 'dmg1');
});

test('Pricing formula price = cost / (1 - margin) with editor-only incomplete flag never shown to customer', () => {
  const priced = priceProposalLines([
    { item_key: 'drywall_hang', effective_quantity: 10, unit_cost_cents: 600 },
    { item_key: 'demo_prep', effective_quantity: 5, unit_cost_cents: null },
  ], 0.4);
  assert.equal(priced.editor_view.lines[0].unit_price_cents, 1000);
  assert.equal(priced.editor_view.priced_subtotal_cents, 10000);
  assert.equal(priced.editor_view.pricing_incomplete, true);
  assert.equal('pricing_incomplete' in priced.customer_view, false);
  assert.equal(priced.customer_view.takes_deposit, false);
});

test('Template merge tags, 48h send-gated nudge, and GBB sign-off -> Sold + Work Order + Lowes buy list', () => {
  const tpl = renderProposalTemplate({ customer: 'Lee County', address: '100 Facility Way', today: '2026-12-08' });
  assert.ok(tpl.rendered_header.includes('Lee County'));
  assert.equal(tpl.terms_and_warranty_text, '[NEEDS YOUR WORDING]');

  const nudge = evaluateUnopenedNudge({ sentAtIso: '2026-12-05T10:00:00Z', nowIso: '2026-12-08T10:00:00Z' });
  assert.equal(nudge.needs_draft_nudge, true);
  assert.equal(nudge.auto_sent, false);

  const signed = executeProposalSignoff({
    workspaceId: 1, jobId: 26149, proposalId: 9, tier: 'best', signedTotalCents: 10000, signerName: 'Owner',
    lines: [{ item_key: 'drywall_hang', label: 'Drywall — hang', effective_quantity: 100, unit: 'SF', pack_size: 32 }],
  });
  assert.equal(signed.job_status, 'Sold');
  assert.equal(signed.takes_deposit, false);
  assert.equal(signed.lowes_buy_list.items[0].packs_to_buy, 4);
});

test('CSS guardrail: zero raw hex outside :root in public/pack-f.css', () => {
  const css = fs.readFileSync(new URL('../public/pack-f.css', import.meta.url), 'utf8');
  const outsideRoot = css.replace(/:root\s*\{[\s\S]*?\}/, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(outsideRoot), false);
});
