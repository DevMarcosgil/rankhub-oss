// Phase F steps 8, 11-14: pure-engine checks for the Strategy Builder presets, the Writing Assistant
// score set, Sensor bands and the configurable rank depth. No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as text from '../src/engines/text.js';
import { SERP_DEPTH } from '../src/jobs/rank_check.js';

test('strategy presets filter and sort as documented', () => {
  const rows = [
    { keyword: 'roof repair richmond ky', volume: 900, kd: 22, intent: 'commercial' },
    { keyword: 'how long does a roof last', volume: 2400, kd: 48, intent: 'informational' },
    { keyword: 'best roofing contractor', volume: 40, kd: 70, intent: 'transactional' },
    { keyword: 'roof leak', volume: 5, kd: 10, intent: 'informational' },
  ];
  assert.deepEqual(text.applyPreset(rows, 'best').map((r) => r.keyword), ['how long does a roof last', 'roof repair richmond ky']);
  assert.deepEqual(text.applyPreset(rows, 'easy').map((r) => r.keyword), ['roof repair richmond ky']);
  assert.deepEqual(text.applyPreset(rows, 'conversions').map((r) => r.keyword), ['roof repair richmond ky', 'best roofing contractor']);
  assert.equal(text.applyPreset(rows, 'traffic')[0].keyword, 'how long does a roof last');
  assert.equal(text.applyPreset(rows, 'nope'), rows);
  const mix = text.intentMix(rows);
  assert.equal(mix[0].intent, 'informational');
  assert.equal(mix.reduce((n, m) => n + m.keywords, 0), 4);
});

test('writing score: readability, seo, tone, filler and stuffing', () => {
  const draft = "We repair roofs in Richmond. Our crew is really quick and just very careful. Call us today and we'll fix the leak. You get a clear price before we start work.";
  const fl = text.fleschReadingEase(draft);
  const dens = text.keywordDensity(draft, 'roof');
  const filler = text.fillerWords(draft);
  assert.equal(filler.count, 3); // really, just, very
  const tone = text.toneOfVoice(draft);
  assert.ok(['very casual', 'casual', 'neutral'].includes(tone.label), tone.label);
  const s = text.writingScore({ flesch: fl, coverage: { used: 6, total: 10 }, density: dens, filler, tone, words: fl.words });
  assert.ok(s.overall > 0 && s.overall <= 10);
  assert.equal(s.originality, null);
  const stuffed = text.writingScore({ flesch: fl, coverage: { used: 6, total: 10 }, density: { count: 30, density: 12 }, filler, tone, words: fl.words });
  assert.equal(stuffed.stuffing, true);
  assert.ok(stuffed.seo < s.seo);
  assert.equal(text.writingScore({}).overall, null);
});

test('sensor bands follow the 0-2 / 2-5 / 5-8 / 8-10 scale', () => {
  assert.deepEqual([0.5, 2, 4.9, 5, 7.9, 8, 10, null].map(text.volatilityBand), ['low', 'normal', 'normal', 'high', 'high', 'very high', 'very high', '—']);
});

test('rank depth defaults to 30 and is a multiple of 10 within 10-100', () => {
  assert.ok(SERP_DEPTH >= 10 && SERP_DEPTH <= 100 && SERP_DEPTH % 10 === 0);
  assert.equal(SERP_DEPTH, process.env.RANKHUB_SERP_DEPTH ? SERP_DEPTH : 30);
});
