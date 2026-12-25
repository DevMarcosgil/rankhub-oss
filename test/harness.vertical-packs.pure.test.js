// Harness Stage 9 — Realty Vertical Pack, pure registry proofs.
// The pack has its OWN registry (src/agents/vertical-packs.js): the W7
// built-in company-template registry stays exactly two templates, untouched.
// The pack is STRUCTURE only: every money anchor is an explicit OWNER BLANK
// (amount_cents null + owner_blank true) — no invented numbers, no seed
// price filler anywhere in the document — and the Brain seed is categories
// only, no content.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const VP = await import('../src/agents/vertical-packs.js');
const { BUILTIN_TEMPLATES } = await import('../src/agents/builtin-templates.js');
const { scanTemplatePayload } = await import('../src/agents/templates.js');

test('the builtin company-template registry is untouched: still exactly two', () => {
  assert.equal(BUILTIN_TEMPLATES.length, 2);
  assert.deepEqual(BUILTIN_TEMPLATES.map((t) => t.slug), ['home-services-company-v1', 'beattyville-facility-pack']);
});

test('the vertical pack registry holds the realty pack, separate from builtins', () => {
  const packs = VP.listVerticalPacks();
  assert.equal(packs.length, 1);
  const pack = VP.getVerticalPack('realty-vertical-v1');
  assert.ok(pack, 'realty pack resolves by slug');
  assert.equal(pack.vertical, 'realty');
  assert.equal(VP.getVerticalPack('home-services-company-v1'), null, 'builtin slugs do not leak into the pack registry');
  assert.equal(VP.getVerticalPack('nope'), null);
});

test('every money anchor in the pack is an explicit OWNER BLANK — no number anywhere', () => {
  const pack = VP.getVerticalPack('realty-vertical-v1');
  const anchors = pack.constitution_defaults.price_anchors;
  assert.ok(anchors.length >= 3, 'the pack names the money anchors a realty owner must set');
  for (const a of anchors) {
    assert.equal(a.amount_cents, null, `anchor '${a.label}' carries no invented amount`);
    assert.equal(a.owner_blank, true, `anchor '${a.label}' is marked as an owner blank`);
  }
  for (const role of pack.roles) assert.equal(role.budget_cap_cents, null, `role '${role.slug}' has no invented budget cap`);
  // No price-shaped filler anywhere in the serialized pack: no $ amounts, no
  // amount_cents with a numeric value.
  const raw = JSON.stringify(pack);
  assert.ok(!/"amount_cents":\s*[0-9]/.test(raw), 'no numeric amount_cents anywhere in the pack');
  assert.ok(!/\$\s?[0-9]/.test(raw), 'no dollar amounts anywhere in the pack');
});

test('role pack: agent, transaction coordinator, showing assistant — governed, review-only', () => {
  const pack = VP.getVerticalPack('realty-vertical-v1');
  assert.deepEqual(pack.roles.map((r) => r.slug), ['realty-agent', 'transaction-coordinator', 'showing-assistant']);
  for (const role of pack.roles) {
    assert.equal(role.kind, 'agent');
    assert.equal(role.credential_scope.mode, 'review_only', `role '${role.slug}' holds zero acting credentials`);
    assert.equal(role.approval_policy.approver, 'owner');
    assert.ok(role.brief.job && role.brief.facts_rule, `role '${role.slug}' carries a governed brief`);
    assert.ok(role.done_conditions.does_not_count.length > 0, `role '${role.slug}' names what does not count as done`);
    assert.ok(role.kill_criteria.length > 0, `role '${role.slug}' has kill criteria`);
  }
});

test('draft SOP templates: listing intake, showing follow-up, offer packet, closing checklist', () => {
  const pack = VP.getVerticalPack('realty-vertical-v1');
  assert.deepEqual(pack.sops.map((s) => s.slug), ['listing-intake', 'showing-follow-up', 'offer-packet-assembly', 'closing-checklist']);
  for (const sop of pack.sops) {
    assert.match(sop.body_md, /DRAFT/, `SOP '${sop.slug}' is marked as a draft template`);
    assert.ok(sop.body_md.length > 200, `SOP '${sop.slug}' has a real body`);
  }
});

test('brain seed is categories only — names, no documents, no content', () => {
  const pack = VP.getVerticalPack('realty-vertical-v1');
  assert.ok(Array.isArray(pack.brain_seed.categories) && pack.brain_seed.categories.length >= 5);
  for (const c of pack.brain_seed.categories) assert.equal(typeof c, 'string');
  assert.equal(pack.brain_seed.documents, undefined, 'the seed carries no documents');
});

test('the pack passes the template secret/record scanner on its template-shaped projection', () => {
  const pack = VP.getVerticalPack('realty-vertical-v1');
  const scan = scanTemplatePayload({
    format: pack.format, format_version: pack.format_version, slug: pack.slug,
    name: pack.name, description: pack.description,
    packages: pack.roles, flows: [], sops: pack.sops,
  });
  assert.deepEqual(scan, { ok: true, violations: [] });
});

test('validateVerticalPack accepts the shipped pack and refuses a filled-in anchor', () => {
  const pack = VP.getVerticalPack('realty-vertical-v1');
  assert.deepEqual(VP.validateVerticalPack(pack), { ok: true, violations: [] });
  const tampered = JSON.parse(JSON.stringify(pack));
  tampered.constitution_defaults.price_anchors[0].amount_cents = 600;
  const bad = VP.validateVerticalPack(tampered);
  assert.equal(bad.ok, false);
  assert.ok(bad.violations.some((v) => /owner blank/i.test(v)), 'a filled money anchor is a violation');
});
