// R-55 AI-Allergic Prospect Sweep — pure tests: catalog entry, the AEO
// undersaturation scan against a fake pool (latest-run grouping, brand
// named vs open cell), the not-armed path, and the funnel snapshot.
import test from 'node:test';
import assert from 'node:assert/strict';

import { getRoutine, scanAiAllergicProspects, AI_ALLERGIC_WEIGHTS } from '../src/flows/routines.js';

test('catalog: R-55 is a weekly scan routine with transparent weights', () => {
  const r = getRoutine('R-55');
  assert.ok(r);
  assert.equal(r.key, 'ai-allergic-prospect-sweep');
  assert.equal(r.kind, 'scan');
  assert.match(r.cadence, /weekly/);
  assert.deepEqual({ ...AI_ALLERGIC_WEIGHTS }, { aeo: 40, hiring: 30, review_pain: 30 });
  assert.equal(AI_ALLERGIC_WEIGHTS.aeo + AI_ALLERGIC_WEIGHTS.hiring + AI_ALLERGIC_WEIGHTS.review_pain, 100);
});

function fakePool({ runs = [], funnel = [] } = {}) {
  return {
    async query(sql) {
      if (sql.includes('FROM ai_runs')) return [runs];
      if (sql.includes('FROM crm_opportunities')) return [funnel];
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

test('scan: a prompt named on any engine is not an open cell; an unnamed one is, with evidence', async () => {
  const pool = fakePool({
    runs: [
      { prompt_id: 1, engine: 'chatgpt', mentions_brand: 0, cited_domains: '["angel.example"]', run_at: '2026-12-15 10:00:00', prompt_text: 'AI consultant for roofers' },
      { prompt_id: 1, engine: 'gemini', mentions_brand: 0, cited_domains: '["angel.example","ghl.example"]', run_at: '2026-12-15 11:00:00', prompt_text: 'AI consultant for roofers' },
      { prompt_id: 2, engine: 'chatgpt', mentions_brand: 1, cited_domains: '["aimypros.com"]', run_at: '2026-12-15 10:00:00', prompt_text: 'AI help for my roofing company' },
    ],
    funnel: [{ status: 'open', n: 3 }, { status: 'won', n: 1 }],
  });
  const findings = await scanAiAllergicProspects(pool, { workspaceId: 1, projectId: 28 });
  const open = findings.filter((f) => f.check_key === 'aeo_cell_open');
  assert.equal(open.length, 1);
  assert.equal(open[0].detail.prompt_id, 1);
  assert.deepEqual(open[0].detail.engines_checked.sort(), ['chatgpt', 'gemini']);
  assert.deepEqual(open[0].detail.cited_domains, ['angel.example', 'ghl.example']);
  assert.equal(open[0].detail.score.aeo, 40);
  assert.equal(open[0].detail.score.hiring, 'NOT_CHECKED');
  const snap = findings.find((f) => f.check_key === 'prospect_funnel_snapshot');
  assert.ok(snap);
  assert.deepEqual(snap.detail.funnel, { open: 3, won: 1, lost: 0, total: 4 });
});

test('scan: no prompt-tracking data files the not-armed finding, never an invented score', async () => {
  const findings = await scanAiAllergicProspects(fakePool({}), { workspaceId: 1, projectId: 28 });
  const na = findings.find((f) => f.check_key === 'aeo_not_armed');
  assert.ok(na);
  assert.equal(na.detail.signals.aeo, 'NOT_CHECKED');
  assert.equal(findings.filter((f) => f.check_key === 'aeo_cell_open').length, 0);
  // The funnel heartbeat still files, at honest zeros.
  const snap = findings.find((f) => f.check_key === 'prospect_funnel_snapshot');
  assert.deepEqual(snap.detail.funnel, { open: 0, won: 0, lost: 0, total: 0 });
});
