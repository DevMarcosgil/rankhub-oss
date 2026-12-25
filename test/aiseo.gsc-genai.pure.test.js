// AISEO-027 — GSC generative-AI appearances into the SEO Optimizer queue. Pure shaping + actions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shapeGenAi, buildQueue } from '../src/seo/optimizer.js';

test('shapeGenAi keeps only AI appearances and normalizes numbers', () => {
  const g = shapeGenAi(
    [
      { searchAppearance: 'AI_OVERVIEW', clicks: '3', impressions: '120', ctr: 0.025, position: 4 },
      { searchAppearance: 'REVIEW_SNIPPET', clicks: 9, impressions: 40, ctr: 0.2, position: 2 },
    ],
    [{ query: 'roof repair cost', page: 'https://x.com/cost', clicks: 3, impressions: 120, ctr: 0.025, position: 4 }],
  );
  assert.equal(g.supported, true);
  assert.equal(g.appearances.length, 1);
  assert.equal(g.appearances[0].impressions, 120);
  assert.equal(g.aiQueries.length, 1);
});

test('shapeGenAi: no AI data -> supported=false and buildQueue adds no AI actions', () => {
  const g = shapeGenAi([], []);
  assert.equal(g.supported, false);
  const q = buildQueue({ queryPages: [], pages: [], titles: {}, inlinks: [], topPages: [], issues: [], brand: 'X', genAi: g });
  assert.equal(q.filter((a) => a.type === 'ai-visibility').length, 0);
});

test('buildQueue emits ai-visibility actions with formula-labelled gains and answer-block drafts', () => {
  const genAi = shapeGenAi(
    [{ searchAppearance: 'AI_OVERVIEW', clicks: 3, impressions: 120, ctr: 0.025, position: 4 }],
    [
      { query: 'roof repair cost', page: 'https://x.com/cost', clicks: 3, impressions: 120, ctr: 0.025, position: 4 },
      { query: 'tiny query', page: 'https://x.com/t', clicks: 0, impressions: 2, ctr: 0, position: 9 },
    ],
  );
  const q = buildQueue({
    queryPages: [{ query: 'roof repair cost', page: 'https://x.com/cost', clicks: 3, impressions: 120, ctr: 0.025, position: 4 }],
    pages: [], titles: {}, inlinks: [], topPages: [], issues: [], brand: 'CRR', genAi,
  });
  const ai = q.filter((a) => a.type === 'ai-visibility');
  assert.equal(ai.length, 1); // the 2-impression query is below the >=5 floor
  assert.match(ai[0].title, /Win the AI answer for "roof repair cost"/);
  assert.equal(ai[0].gain, Math.round(120 * (0.11 - 0.025)));
  assert.match(ai[0].gainBasis, /expected CTR at #3/);
  assert.equal(ai[0].fix.kind, 'answer-block');
  assert.match(ai[0].fix.draft, /answer block/i);
  assert.match(ai[0].fix.draft, /FAQPage schema/);
});
