import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSeoActionQueue, appendLinkScan, EOS_ROLES, buildRoleTodayConsole } from '../src/ops/ops-engines.js';
import { mountPackI } from '../src/ops/mount-pack-i.js';

test('SEO Action Queue catches striking distance, low CTR, cannibalization, and never auto-publishes', () => {
  const res = buildSeoActionQueue({
    gscRows: [
      { page: '/roof-repair', query: 'roof repair ky', position: 8, impressions: 500, ctr: 0.01 },
      { page: '/roofing', query: 'roof repair ky', position: 12, impressions: 300, ctr: 0.03 },
    ],
    statOnlyPages: [{ page_url: '/stats', has_diagnosis: false }],
  });
  assert.equal(res.auto_publish, false);
  assert.ok(res.actions.some((a) => a.action_type === 'striking_distance'));
  assert.ok(res.actions.some((a) => a.action_type === 'low_ctr_meta_rewrite'));
  assert.ok(res.actions.some((a) => a.action_type === 'cannibalization_flag'));
  assert.equal(res.retrofits[0].action, 'fold_into_parent');
});

test('Own Link Repository appends without wiping prior edges', () => {
  const r1 = appendLinkScan([], [{ source_url: 'https://a.com', target_url: 'https://acmeroofing.example/' }], 1);
  const r2 = appendLinkScan(r1.edges, [{ source_url: 'https://b.com', target_url: 'https://acmefacilities.example/' }], 2);
  assert.equal(r2.edges.length, 2);
  assert.equal(r2.domain_counts['acmeroofing.example'], 1);
  assert.equal(r2.domain_counts['acmefacilities.example'], 1);
});

test('EOS Today Console caps at 5 attention items and leaves 13-week cash forecast visibly empty without real data', () => {
  assert.equal(EOS_ROLES.length, 9);
  const cfo = buildRoleTodayConsole({ role: 'CFO', attentionItems: [1, 2, 3, 4, 5, 6, 7] });
  assert.equal(cfo.attention_items.length, 5);
  assert.equal(cfo.scorecard.thirteen_week_cash_forecast, null);
  assert.equal(cfo.scorecard.thirteen_week_forecast_status, 'empty_no_source_data');
});

test('Pack I routes enforce 401 unauth, 403 money.view on CFO/Owner scorecards, and 404 cross-workspace', async () => {
  const routes = new Map();
  mountPackI({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, { getScope: (r) => r._scope });
  const run = async (k, req) => {
    let statusCode = 200;
    const reply = { code(c) { statusCode = c; return this; }, send(p) { return p; } };
    await routes.get(k)(req, reply);
    return statusCode;
  };
  assert.equal(await run('POST /api/ops/seo-action-queue', { _scope: null }), 401);
  assert.equal(await run('POST /api/ops/eos/today', { _scope: { workspaceId: 1, canMoney: false }, body: { role: 'CFO' } }), 403);
  assert.equal(await run('GET /api/ops/links/:workspaceId', { _scope: { workspaceId: 1, canMoney: true }, params: { workspaceId: 2 } }), 404);
});
