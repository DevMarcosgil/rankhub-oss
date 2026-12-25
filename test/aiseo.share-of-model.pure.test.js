// AISEO-195 seed — Share of Model per engine: 28d vs prior 28d, counted ratios only. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shareOfModel } from '../src/engines/share-of-model.js';

const NOW = new Date('2026-11-30T12:00:00Z');
const d = (daysAgo) => new Date(NOW.getTime() - daysAgo * 86400000);
const run = (engine, daysAgo, over = {}) => ({ engine, run_at: d(daysAgo), mentions_brand: 0, mentions_domain: 0, cited: [], ...over });

test('shareOfModel splits windows per engine and computes the delta', () => {
  const rows = [
    run('chatgpt', 3, { mentions_brand: 1, mentions_domain: 1, cited: ['acmeroofing.example'] }),
    run('chatgpt', 5),
    run('chatgpt', 40, { mentions_brand: 1 }),
    run('chatgpt', 45),
    run('perplexity', 2, { mentions_brand: 1 }),
    run('chatgpt', 90, { mentions_brand: 1 }), // outside both windows
    { ...run('gemini', 1), error: 'boom' },    // errored runs never count
  ];
  const s = shareOfModel(rows, { domain: 'acmeroofing.example', now: NOW });
  assert.equal(s.windowDays, 28);
  const cg = s.engines.find((e) => e.engine === 'chatgpt');
  assert.equal(cg.runs, 2);
  assert.equal(cg.mentionRate, 50);
  assert.equal(cg.citedAnswers, 1);
  assert.equal(cg.prevRuns, 2);
  assert.equal(cg.prevMentionRate, 50);
  assert.equal(cg.deltaPp, 0);
  const px = s.engines.find((e) => e.engine === 'perplexity');
  assert.equal(px.mentionRate, 100);
  assert.equal(px.deltaPp, null); // no prior window: no invented delta
  assert.equal(s.engines.find((e) => e.engine === 'gemini'), undefined);
});

test('shareOfModel of nothing is an empty scoreboard, never a blended zero', () => {
  const s = shareOfModel([], { domain: 'x.com', now: NOW });
  assert.deepEqual(s.engines, []);
});
