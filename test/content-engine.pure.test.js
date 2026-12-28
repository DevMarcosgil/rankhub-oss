// G-06 pure tests: the pricing guard, the Whitespark query split, topic mining, draft
// generation (benefits lead / price late / no figures), and the no-publish source proof.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scrubInternalPricing, pricingHits, classifyQuery, mineTopics, generatePage, pageToSections, sourceSentences } from '../src/seo/content-engine.js';

test('pricing guard: currency figures, per-unit rates, margins and rate-card language are dropped', () => {
  const dirty = [
    'TPO runs $5 to $7 per square foot on most jobs.',
    'Our rate is $2.50/SF for walls only, paint included.',
    'We price the job at cost plus a 40% margin.',
    'The internal pricing sheet says the sub rate is firm.',
    'We tear off the old roof down to the deck and inspect every sheet of decking.',
    'A standard job takes two to three days once materials land.',
  ].join(' ');
  const out = scrubInternalPricing(dirty);
  assert.equal(out.removedCount, 4);
  assert.deepEqual(Object.keys(out.removedKinds).sort(), ['currency_figure', 'margin_figure', 'per_unit_rate', 'rate_card_language']);
  assert.match(out.text, /tear off the old roof/);
  assert.match(out.text, /two to three days/);
  assert.ok(!/\$/.test(out.text), 'no dollar sign survives');
  assert.ok(!/40%/.test(out.text));
  // The report carries labels + counts only — the figures themselves are never re-stored.
  const report = JSON.stringify(out.removedKinds);
  assert.ok(!/40|2\.50|\$5/.test(report), `figures leaked into the guard report: ${report}`);
  assert.ok(Object.keys(out.removedKinds).every((k) => !/\d/.test(k)));
});

test('pricing guard: clean copy passes untouched', () => {
  const clean = 'We walk the roof with you and explain what we find in plain words. The written quote comes before any work starts.';
  const out = scrubInternalPricing(clean);
  assert.equal(out.removedCount, 0);
  assert.equal(out.text, clean);
  assert.deepEqual(pricingHits('Nothing priced here.'), []);
});

test('classifyQuery: the Whitespark split — local is the small surface', () => {
  assert.equal(classifyQuery('roof repair near me'), 'local');
  assert.equal(classifyQuery('roofers in 41311'), 'local');
  assert.equal(classifyQuery('how long does a roof replacement take'), 'hybrid'); // question + service
  assert.equal(classifyQuery('what is a TPO roof'), 'informational');
  assert.equal(classifyQuery('how much does a new roof cost'), 'hybrid');
  assert.equal(classifyQuery('why is my ceiling staining after rain'), 'informational');
});

const SOP = {
  id: 7, title: 'Roof replacement',
  body_md: [
    '# Roof replacement', '',
    '## How long does a roof replacement take?',
    'Most homes are finished in two to three days once the crew starts work.',
    'Weather can add a day, and we tell you the moment the forecast changes the plan.',
    '',
    '## Pricing notes',
    'TPO runs $5 to $7 per square foot and our margin is 40 percent on materials.',
    '',
    '## What happens after you call',
    'We come out, measure the roof, and walk the attic for hidden water damage.',
    'Then you get the options in writing and decide with no pressure at all.',
  ].join('\n'),
};

test('mineTopics: SOP headings become faq/cost/next_steps topics; local keywords are skipped', () => {
  const topics = mineTopics({
    procedures: [SOP],
    keywords: [
      { keyword: 'roof repair near me', volume: 900 },
      { keyword: 'how much does a metal roof cost', volume: 300 },
      { keyword: 'signs you need a new roof', volume: 150 },
    ],
  });
  const kinds = topics.map((t) => t.kind);
  assert.ok(kinds.includes('faq'), 'question heading -> faq');
  assert.ok(kinds.includes('cost'), 'cost keyword -> cost page');
  assert.ok(kinds.includes('next_steps'), 'process heading/SOP -> next steps');
  assert.ok(!topics.some((t) => /near me/.test(t.targetQuery)), 'pure local query never becomes a topic');
  const faq = topics.find((t) => t.kind === 'faq' && t.sourceDocIds.length);
  assert.deepEqual(faq.sourceDocIds, [7]);
  assert.ok(faq.excerpts.every((s) => !pricingHits(s).length), 'topic excerpts are already scrubbed');
});

test('generatePage: cost page carries NO figures, benefits lead, price (the CTA) comes last', () => {
  const [topic] = mineTopics({ procedures: [SOP], keywords: [{ keyword: 'how much does a metal roof cost', volume: 10 }] }).filter((t) => t.kind === 'cost');
  const page = generatePage(topic, { businessName: 'Acme Roof Repair' });
  for (const sentence of page.bodyMd.split(/(?<=[.!?])\s+/)) assert.deepEqual(pricingHits(sentence), [], `pricing leaked: ${sentence}`);
  assert.ok(!/\$\s?\d/.test(page.bodyMd));
  assert.ok(!/40 percent|40%/.test(page.bodyMd));
  const ctaAt = page.bodyMd.indexOf('written quote');
  assert.ok(ctaAt > page.bodyMd.indexOf('What affects the cost'), 'the ask comes after the value');
  assert.equal(page.guard.removedCount >= 0, true);
});

test('generatePage: next-steps page reuses scrubbed SOP sentences', () => {
  const topics = mineTopics({ procedures: [SOP], keywords: [] });
  const t = topics.find((x) => x.kind === 'next_steps');
  const page = generatePage(t, { businessName: 'Acme Roof Repair' });
  assert.match(page.bodyMd, /measure the roof/);
  assert.ok(!/\$/.test(page.bodyMd));
  assert.match(page.metaTitle, /Acme Roof Repair/);
});

test('sourceSentences + pageToSections shapes', () => {
  const s = sourceSentences(SOP.body_md);
  assert.ok(s.length >= 3);
  assert.ok(s.every((x) => !pricingHits(x).length));
  const content = pageToSections('# Title\n\nHello world, this is a paragraph.\n\n## Next\n\n- step one');
  assert.equal(content.sections[0].columns[0].elements[0].type, 'heading');
  assert.ok(content.sections[0].columns[0].elements.some((e) => e.type === 'text'));
});

test('NO-PUBLISH PROOF: engine sources contain no publish call and no published-content write', () => {
  for (const f of ['src/seo/content-engine.js', 'src/tools/content-engine.js']) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(!/publishSite|\.publish\(|publishPage/.test(src), `${f} must not call a publish path`);
    assert.ok(!/published_content\s*=|SET published_content/.test(src), `${f} must not write published_content`);
    assert.ok(!/status\s*=\s*'published'|status: 'published'/.test(src), `${f} must not mark anything published`);
  }
});
