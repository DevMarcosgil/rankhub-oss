// GTM Executors Phase 3 — pure half: the activation-draft composer.
// Present fields personalize, absent fields omit their clause (never a
// placeholder), the offer line is verbatim, no price is ever introduced,
// every used field is named in citations, and the Dobson patterns rotate
// deterministically by touch. Plus the assisted-only mode gate.
//   node scripts/quiet.mjs -- node --test test/gtm-drafting.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

const drafting = await import('../src/gtm/drafting.js');
const { modeAllowedFor } = await import('../src/gtm/runners.js');

const ICP = { who: 'roofing company owners', pain: 'chasing storm leads by hand', outcome: 'a booked-out repair calendar', timeframe: '90 days', excluded: 'storm chasers' };
const OFFER = 'We help roofing company owners achieve a booked-out repair calendar without chasing storm leads by hand within 90 days.';
const CONTACT = { id: 11, name: 'Dana Miller', company: 'Miller Roofing', email: 'dana@miller.example', phone: '(859) 555-0111' };
const ENRICH = { website: 'https://millerroofing.example', rating: 4.8, reviews: 41 };

test('pattern rotation: touch 1 small-ask, 2 pain-bump, 3 direct-close, then repeat', () => {
  const got = [1, 2, 3, 4, 5, 6, 7].map((t) => drafting.composeDraft({ contact: CONTACT, enrichment: ENRICH, icp: ICP, offerLine: OFFER, touch: t, touches: 3 }).citations.pattern);
  assert.deepEqual(got, ['small-ask', 'pain-bump', 'direct-close', 'small-ask', 'pain-bump', 'direct-close', 'small-ask']);
  assert.deepEqual(drafting.PATTERNS.map((p) => p.key), ['small-ask', 'pain-bump', 'direct-close']);
});

test('present fields personalize: company, website, rating and reviews all land in the draft', () => {
  const d = drafting.composeDraft({ contact: CONTACT, enrichment: ENRICH, icp: ICP, offerLine: OFFER, touch: 1, touches: 3 });
  assert.match(d.subject, /Miller Roofing/);
  assert.match(d.body, /Dana/);
  assert.match(d.body, /millerroofing\.example/);
  assert.match(d.body, /4\.8/);
  assert.match(d.body, /41/);
  assert.deepEqual(d.citations.enrichmentFields, ['website', 'rating', 'reviews']);
});

test('the offer line is verbatim, exactly as the campaign carries it', () => {
  for (const touch of [1, 2, 3]) {
    const d = drafting.composeDraft({ contact: CONTACT, enrichment: ENRICH, icp: ICP, offerLine: OFFER, touch, touches: 3 });
    assert.ok(d.body.includes(OFFER), `touch ${touch} carries the offer line verbatim`);
  }
});

test('citations are exact: touch 2 names every ICP field it used and no enrichment it did not', () => {
  const d = drafting.composeDraft({ contact: CONTACT, enrichment: {}, icp: ICP, offerLine: OFFER, touch: 2, touches: 3 });
  assert.deepEqual(d.citations, { icpFields: ['who', 'pain', 'outcome', 'timeframe'], enrichmentFields: [], pattern: 'pain-bump' });
  assert.match(d.body, /roofing company owners/);
  assert.match(d.body, /chasing storm leads by hand/);
  assert.match(d.body, /booked-out repair calendar/);
  assert.match(d.body, /90 days/);
});

test('absent fields omit their clause: an empty context still drafts clean, with no placeholder', () => {
  for (const touch of [1, 2, 3]) {
    const d = drafting.composeDraft({ contact: {}, enrichment: {}, icp: {}, offerLine: '', touch, touches: 3 });
    const all = `${d.subject}\n${d.body}`;
    assert.doesNotMatch(all, /undefined|null|\{\{|NaN/);
    assert.ok(d.body.length > 40, 'a real draft, not an empty shell');
    assert.deepEqual(d.citations.icpFields, []);
    assert.deepEqual(d.citations.enrichmentFields, []);
  }
});

test('partial context: only the present enrichment fields are used and cited', () => {
  const d = drafting.composeDraft({ contact: { name: 'Sam' }, enrichment: { rating: 5 }, icp: {}, offerLine: OFFER, touch: 1, touches: 3 });
  assert.deepEqual(d.citations.enrichmentFields, ['rating']);
  assert.match(d.body, /5-star/);
  assert.doesNotMatch(d.body, /reviews|https?:\/\//);
});

test('no price is ever introduced: no currency token appears unless an input carried one', () => {
  for (const touch of [1, 2, 3]) {
    const d = drafting.composeDraft({ contact: CONTACT, enrichment: ENRICH, icp: ICP, offerLine: OFFER, touch, touches: 3 });
    assert.doesNotMatch(`${d.subject} ${d.body}`, /\$|USD|price|cost per/i);
  }
});

test('no fabricated facts: a bare contact yields a draft naming nothing but that contact', () => {
  const d = drafting.composeDraft({ contact: { name: 'Jo Park', company: 'Park Builders' }, enrichment: {}, icp: {}, offerLine: '', touch: 2, touches: 3 });
  assert.match(d.body, /Jo/);
  assert.match(d.subject, /Park Builders/);
  assert.doesNotMatch(`${d.subject} ${d.body}`, /star|reviews|website|owners|days/i);
});

test('checklist draft: provided items first, then the live gates named as steps, offer verbatim', () => {
  const c = drafting.composeChecklistDraft({ campaign: { name: 'Launch Push' }, icp: ICP, offerLine: OFFER, items: ['Warm the inboxes'] });
  assert.match(c.title, /Launch Push/);
  assert.equal(c.items[0], 'Warm the inboxes');
  assert.ok(c.items.some((i) => i.includes(OFFER)), 'the offer line rides verbatim');
  assert.ok(c.items.some((i) => /DNC/i.test(i)), 'the DNC gate is a named step');
  assert.ok(c.items.some((i) => /consent/i.test(i)), 'consent is a named step');
  assert.ok(c.items.some((i) => /quiet hours/i.test(i)), 'quiet hours are a named step');
});

test('checklist draft with no context still names the gates and invents nothing', () => {
  const c = drafting.composeChecklistDraft({ campaign: {}, icp: {}, offerLine: '', items: [] });
  assert.ok(c.items.length >= 3);
  assert.doesNotMatch(c.items.join(' '), /undefined|null|\{\{/);
});

test('mode gate: the drafter is assisted-only; the watcher takes every mode', () => {
  assert.equal(modeAllowedFor('activation-drafter', 'assisted').ok, true);
  const auto = modeAllowedFor('activation-drafter', 'auto');
  assert.equal(auto.ok, false);
  assert.match(auto.reason, /assisted/);
  assert.equal(modeAllowedFor('activation-drafter', 'manual').ok, false);
  assert.equal(modeAllowedFor('signal-watcher', 'auto').ok, true);
  assert.equal(modeAllowedFor('signal-watcher', 'manual').ok, true);
  assert.equal(modeAllowedFor('nope', 'auto').ok, false);
});
