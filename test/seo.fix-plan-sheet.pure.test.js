import { identity as tr } from '../src/i18n.js';
/**
 * Pure tests for the SEO Fix Plan sheet (SEO_FIX_ENGINE lane, migration 715):
 * the view-model shaper (src/seo/fix-plan-sheet.js) and the sheet partial
 * (views/partials/seo-fix-plan-sheet.ejs) that the SEO Optimizer renders only
 * while config.seo.fixEngine is on. Fixtures mirror the exact response shapes
 * of src/routes/seo-fix-engine-plugin.js and use dummy Project 22 data only.
 * Run: node scripts/quiet.mjs -- node --test test/seo.fix-plan-sheet.pure.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  shapeFixPlanIssues,
  shapePlanView,
  shapeExecuteView,
  shapeVerifyView,
} from '../src/seo/fix-plan-sheet.js';

const PARTIAL = fileURLToPath(new URL('../views/partials/seo-fix-plan-sheet.ejs', import.meta.url));
const OPTIMIZER_VIEW = fileURLToPath(new URL('../views/tools/optimizer.ejs', import.meta.url));

// --- shapeFixPlanIssues: crawl_issues rows -> the generate endpoint's issues[] ---

test('shapeFixPlanIssues renames ruleId to id and attaches the crawl-recorded title only where one exists', () => {
  const issues = [
    { ruleId: 'http_error', severity: 'error', url: 'https://bluegrasstest.example/old-page/', detail: 'HTTP 404' },
    { ruleId: 'title_long', severity: 'warning', url: 'https://bluegrasstest.example/services/', detail: '72 chars' },
    { ruleId: 'title_long', severity: 'warning', url: 'https://bluegrasstest.example/no-title/', detail: '88 chars' },
    { ruleId: 'img_alt_missing', severity: 'warning', url: 'https://bluegrasstest.example/storm/', detail: 'no alt' },
    { ruleId: 'orphan_page', severity: 'warning', url: '', detail: 'missing url row is dropped' },
    { severity: 'warning', url: 'https://bluegrasstest.example/x/', detail: 'missing rule id row is dropped' },
  ];
  const titles = {
    'https://bluegrasstest.example/services/': { title: 'This Is A Way Too Long Roofing Services Page Title For Lexington And Richmond Kentucky', description: null },
  };
  assert.deepEqual(shapeFixPlanIssues(issues, titles), [
    { id: 'http_error', url: 'https://bluegrasstest.example/old-page/' },
    { id: 'title_long', url: 'https://bluegrasstest.example/services/', current_title: 'This Is A Way Too Long Roofing Services Page Title For Lexington And Richmond Kentucky' },
    { id: 'title_long', url: 'https://bluegrasstest.example/no-title/' },
    { id: 'img_alt_missing', url: 'https://bluegrasstest.example/storm/' },
  ]);
});

test('shapeFixPlanIssues tolerates empty and missing inputs without inventing rows', () => {
  assert.deepEqual(shapeFixPlanIssues([], {}), []);
  assert.deepEqual(shapeFixPlanIssues(undefined, undefined), []);
  assert.deepEqual(shapeFixPlanIssues(null, null), []);
});

// --- shapePlanView: POST /api/seo/fix-plans/generate response ---

const GENERATE_RES = {
  fix_plan_id: 41,
  project_id: 22,
  actions_count: 2,
  approval_token: 'one-time-token-abc123',
  actions: [
    { pillar: 'seo', action_type: 'redirect_301', adapter: 'wordpress_rest', risk_tier: 'safe_auto', target_url: 'https://bluegrasstest.example/old-page/', after_payload_json: { from_path: '/old-page/', to_path: '/services/', source_page_to_update: null }, verification_rule: { http_status: 301, location_contains: '/services/' } },
    { pillar: 'geo_ai', action_type: 'upsert_llms_txt', adapter: 'wp_cli_ssh', risk_tier: 'safe_auto', target_url: 'https://bluegrasstest.example/llms.txt', after_payload_json: { target_cities: [] }, verification_rule: { http_status: 200, must_contain: [] } },
  ],
};

test('shapePlanView maps the generate response to display rows and never carries the approval token', () => {
  const vm = shapePlanView(GENERATE_RES);
  assert.equal(vm.planId, 41);
  assert.equal(vm.actionsCount, 2);
  assert.deepEqual(vm.actions, [
    { type: 'redirect_301', target: 'https://bluegrasstest.example/old-page/', pillar: 'seo', adapter: 'wordpress_rest', risk: 'safe_auto' },
    { type: 'upsert_llms_txt', target: 'https://bluegrasstest.example/llms.txt', pillar: 'geo_ai', adapter: 'wp_cli_ssh', risk: 'safe_auto' },
  ]);
  assert.ok(!JSON.stringify(vm).includes('one-time-token-abc123'), 'the one-time approval token must never enter a renderable view model');
});

test('shapePlanView falls back to the actions array length when actions_count is absent', () => {
  const vm = shapePlanView({ fix_plan_id: 9, actions: GENERATE_RES.actions });
  assert.equal(vm.planId, 9);
  assert.equal(vm.actionsCount, 2);
});

// --- shapeExecuteView: POST /api/seo/fix-plans/:id/execute response ---

test('shapeExecuteView surfaces a ship-dark-blocked live attempt honestly (no fake applied)', () => {
  const vm = shapeExecuteView({
    fix_plan_id: 41,
    dry_run: false,
    results: [
      { action_id: 7, action_type: 'redirect_301', status: 'dry_run_ok', dry_run: true, ship_dark_blocked: true, diff: { target: 'https://bluegrasstest.example/old-page/' } },
      { action_id: 8, action_type: 'upsert_llms_txt', status: 'skipped', reason: 'no_adapter_registered' },
    ],
  });
  assert.equal(vm.planId, 41);
  assert.equal(vm.dryRun, false);
  assert.equal(vm.liveBlocked, true);
  assert.deepEqual(vm.rows, [
    { actionId: 7, type: 'redirect_301', status: 'dry_run_ok', note: 'ship_dark_blocked' },
    { actionId: 8, type: 'upsert_llms_txt', status: 'skipped', note: 'no_adapter_registered' },
  ]);
  assert.deepEqual(vm.totals, { total: 2, failed: 0, byStatus: { dry_run_ok: 1, skipped: 1 } });
});

test('shapeExecuteView passes errors through verbatim and counts failures', () => {
  const vm = shapeExecuteView({
    fix_plan_id: 41,
    dry_run: true,
    results: [
      { action_id: 7, action_type: 'redirect_301', status: 'dry_run_ok', dry_run: true, ship_dark_blocked: false },
      { action_id: 9, action_type: 'update_meta', status: 'failed', error: 'wp_rest_error_500' },
    ],
  });
  assert.equal(vm.liveBlocked, false);
  assert.deepEqual(vm.rows[1], { actionId: 9, type: 'update_meta', status: 'failed', note: 'wp_rest_error_500' });
  assert.deepEqual(vm.totals, { total: 2, failed: 1, byStatus: { dry_run_ok: 1, failed: 1 } });
});

// --- shapeVerifyView: POST /api/seo/fix-plans/:id/verify response ---

test('shapeVerifyView maps per-action verdicts and totals', () => {
  const vm = shapeVerifyView({
    fix_plan_id: 41,
    verified: false,
    checks: [
      { action_id: 7, target_url: 'https://bluegrasstest.example/old-page/', passed: false, failures: ['expected_status_301_got_200'] },
      { action_id: 8, target_url: 'https://bluegrasstest.example/llms.txt', passed: true, failures: [] },
    ],
  });
  assert.equal(vm.planId, 41);
  assert.equal(vm.verified, false);
  assert.deepEqual(vm.checks, [
    { actionId: 7, target: 'https://bluegrasstest.example/old-page/', passed: false, failures: ['expected_status_301_got_200'] },
    { actionId: 8, target: 'https://bluegrasstest.example/llms.txt', passed: true, failures: [] },
  ]);
  assert.deepEqual(vm.totals, { total: 2, passed: 1, failed: 1 });
});

// --- The sheet partial: absent without the flag payload, present with it ---

const FE = {
  enabled: true,
  projectId: 22,
  domain: 'bluegrasstest.example',
  issues: [{ id: 'http_error', url: 'https://bluegrasstest.example/old-page/' }],
};

test('sheet partial renders nothing when the fix-engine payload is absent or disabled', async () => {
  assert.equal((await ejs.renderFile(PARTIAL, { tr, fe: null })).trim(), '');
  assert.equal((await ejs.renderFile(PARTIAL, { tr, fe: { enabled: false } })).trim(), '');
});

test('sheet partial renders the 1-tap flow (draft, dry-run, push live, verify) when enabled', async () => {
  const html = await ejs.renderFile(PARTIAL, { tr, fe: FE });
  assert.match(html, /data-fix-plan-sheet/);
  assert.match(html, /Draft Fix Plan/);
  assert.match(html, /Preview Dry-Run/);
  assert.match(html, /Push Fixes Live/);
  assert.match(html, /Verify/);
  assert.match(html, /\/api\/seo\/fix-plans\/generate/);
  assert.match(html, /bluegrasstest\.example/);
  assert.match(html, /1 crawl issue/);
});

test('sheet partial with no project domain offers no live buttons, only the honest note', async () => {
  const html = await ejs.renderFile(PARTIAL, { tr, fe: { ...FE, domain: '' } });
  assert.match(html, /no domain/i);
  assert.doesNotMatch(html, /data-fp-generate[^>]*type="submit"|data-fp-generate"\s+class="btn"/);
});

test('optimizer view includes the sheet only behind the fixEngine view-model flag', () => {
  const src = readFileSync(OPTIMIZER_VIEW, 'utf8');
  assert.match(src, /vm\.extra && vm\.extra\.fixEngine/);
  assert.match(src, /seo-fix-plan-sheet\.ejs/);
});
