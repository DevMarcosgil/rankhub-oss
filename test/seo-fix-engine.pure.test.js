/**
 * Pure tests for the SEO Fix Engine (src/seo/fix-engine.js) — external pack
 * 2026-12-09 adapted at intake. Fixtures use dummy Project 22 data only.
 * Run: node scripts/quiet.mjs -- node --test test/seo-fix-engine.pure.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileFixActionsFromAudit,
  buildJobToSeoDraftBundle,
  WordPressRestAdapter,
  verifyFixActionLive,
  trimSeoTitle,
  newApprovalToken,
  hashApprovalToken,
  approvalTokenMatches,
} from '../src/seo/fix-engine.js';

const PROJECT_22 = {
  id: 22,
  name: 'Bluegrass Test Services LLC',
  phone: '(859) 555-0199',
  domain: 'bluegrasstest.example',
};

test('compileFixActionsFromAudit compiles 404, title, alt, orphan, og, schema, and llms.txt into atomic actions', () => {
  const actions = compileFixActionsFromAudit({
    domain: PROJECT_22.domain,
    targetCities: ['Lexington', 'Richmond'],
    defaultOgImage: 'https://bluegrasstest.example/og.jpg',
    issues: [
      { id: 'http_error', url: 'https://bluegrasstest.example/old-page/', redirect_target: '/services/' },
      { id: 'title_long', url: 'https://bluegrasstest.example/services/', current_title: 'This Is A Way Too Long Roofing Services Page Title For Lexington And Richmond Kentucky' },
      { id: 'img_alt_missing', url: 'https://bluegrasstest.example/storm/', attachment_id: 42, proposed_alt: 'Storm roof inspection' },
      { id: 'orphan_page', url: 'https://bluegrasstest.example/guide/', hub_url: 'https://bluegrasstest.example/services/' },
      { id: 'og_missing', url: 'https://bluegrasstest.example/post-1/' },
      { id: 'schema_recommended_missing', url: 'https://bluegrasstest.example/', geo: '38.0406, -84.5037' },
      { id: 'llms_txt_missing', url: 'https://bluegrasstest.example/llms.txt' },
    ],
  });

  assert.equal(actions.length, 7);
  const titleAction = actions.find((a) => a.action_type === 'update_meta');
  assert.ok(titleAction.after_payload_json.rank_math_title.length <= 60);
  assert.equal(actions.find((a) => a.action_type === 'redirect_301').verification_rule.http_status, 301);
  assert.equal(actions.find((a) => a.action_type === 'upsert_llms_txt').pillar, 'geo_ai');
});

test('intake rule: no invented alt text — img_alt_missing without a proposed alt compiles no action', () => {
  const actions = compileFixActionsFromAudit({
    domain: PROJECT_22.domain,
    issues: [{ id: 'img_alt_missing', url: 'https://bluegrasstest.example/storm/', attachment_id: 42 }],
  });
  assert.equal(actions.length, 0);
});

test('intake rule: schema priceRange is never defaulted — absent unless the audit supplies it', () => {
  const actions = compileFixActionsFromAudit({
    domain: PROJECT_22.domain,
    issues: [{ id: 'schema_recommended_missing', url: 'https://bluegrasstest.example/', geo: '38.0406, -84.5037' }],
  });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].after_payload_json.priceRange, null);
});

test('buildJobToSeoDraftBundle creates draft-only Job Log, GBP Post, and City-Tagged Review SMS', () => {
  const bundle = buildJobToSeoDraftBundle({
    project: PROJECT_22,
    job: {
      id: 901,
      city: 'Richmond',
      service_name: 'Chimney Flashing Repair',
      customer_first_name: 'Alex',
      service_page_url: '/chimney-flashing-repair-richmond-ky/',
      dated_photo_ids: [101, 102],
    },
    reviewUrl: 'https://g.page/r/example/review',
  });

  assert.equal(bundle.job_log_draft.post_status, 'draft');
  assert.equal(bundle.job_log_draft.slug, 'job-log-richmond-chimney-flashing-repair-901');
  assert.match(bundle.review_sms_draft.body, /Richmond/);
  assert.match(bundle.review_sms_draft.body, /Chimney Flashing Repair/);
  assert.equal(bundle.gbp_post_draft.risk_tier, 'review_required');
});

test('WordPressRestAdapter obeys Ship Dark flag (enabled=false blocks live writes)', async () => {
  const adapter = new WordPressRestAdapter({
    siteUrl: 'https://bluegrasstest.example',
    username: 'demo',
    appPassword: 'secret',
    enabled: false,
  });

  const res = await adapter.execute(
    { action_type: 'update_meta', target_url: 'https://bluegrasstest.example/', after_payload_json: { post_id: 7 } },
    { dryRun: false }
  );

  assert.equal(res.status, 'dry_run_ok');
  assert.equal(res.ship_dark_blocked, true);
});

test('verifyFixActionLive validates HTTP 200, title length <= 60, and JSON-LD tokens', async () => {
  const mockFetch = async () => ({
    status: 200,
    headers: new Map(),
    text: async () => '<html><head><title>Roof Repair Lexington, KY</title></head><body>GeoCoordinates priceRange</body></html>',
  });

  const result = await verifyFixActionLive(
    {
      target_url: 'https://bluegrasstest.example/',
      verification_rule: { http_status: 200, max_title_len: 60, must_contain: ['GeoCoordinates', 'priceRange'] },
    },
    { fetchImpl: mockFetch }
  );

  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
});

test('trimSeoTitle cleanly truncates at word boundary under 60 chars', () => {
  const out = trimSeoTitle('Roof Repair in Lexington Kentucky Real Prices And Written Verdict Central Roof', 58);
  assert.ok(out.length <= 58);
  assert.ok(!out.endsWith(' '));
});

test('approval tokens: only the sha256 hash is stored; matching is exact', () => {
  const raw = newApprovalToken();
  const hash = hashApprovalToken(raw);
  assert.equal(hash.length, 64);
  assert.notEqual(hash, raw);
  assert.equal(approvalTokenMatches(raw, hash), true);
  assert.equal(approvalTokenMatches('deadbeef', hash), false);
  assert.equal(approvalTokenMatches(null, hash), false);
  assert.equal(approvalTokenMatches(raw, null), false);
});
