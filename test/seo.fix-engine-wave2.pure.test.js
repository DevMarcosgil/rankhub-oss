import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWordPressRestAdapter, isLivePushAllowed } from '../src/seo/adapters/wordpress-rest.js';
import { getAdapter, listAdapters } from '../src/seo/adapters/index.js';
import { buildLlmsTxt, buildLocalSchemaGraph, scoreAiOverviewAnswer, buildServiceCityDraft } from '../src/seo/geo-factory.js';
import { buildJobFlywheelPack } from '../src/seo/job-flywheel.js';
import { verifyLiveTargets } from '../src/seo/live-verifier.js';
import { createSeoFixEngineMcpHandler } from '../src/seo/fix-engine-mcp.js';
import { seoFixEngineWave2Plugin } from '../src/routes/seo-fix-engine-wave2-plugin.js';
import { createSeoFixEngineWave2Store } from '../src/seo/fix-engine-wave2-store.js';
import { buildIndexNowPayload, submitIndexNow, buildHtaccessRules, buildStaticApplyBundle } from '../src/seo/indexing-and-export.js';
import { runOneButtonSeoFix } from '../src/seo/one-button-runner.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Stress-test isolation: ONLY dummy Project 22 (Bluegrass Test Services LLC).
const TEST_SCOPE = { workspace_id: 1, project_id: 22 };
const TEST_BRAND = {
  brand: 'Bluegrass Test Services LLC',
  name: 'Bluegrass Test Services LLC',
  domain: 'https://bluegrass-test.example',
  phone: '(859) 555-0199',
  serviceArea: ['Richmond, KY', 'Lexington, KY'],
  services: ['Roof Repair', 'Gutter Installation'],
  review_url: 'https://g.page/r/bluegrass-test/review',
};

test('Migration 719 complies with MariaDB DDL guardrails', () => {
  const sql = fs.readFileSync(path.join(ROOT, 'migrations/719_seo_fix_engine_wave2.sql'), 'utf8');
  assert.match(sql, /ENGINE=InnoDB;/);
  assert.doesNotMatch(sql, /DEFAULT CHARSET/i);
  assert.doesNotMatch(sql, /COLLATE/i);
  assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i);
  assert.match(sql, /workspace_id INT NOT NULL/);
  assert.match(sql, /project_id INT NOT NULL/);
  assert.match(sql, /push_enabled TINYINT\(1\) NOT NULL DEFAULT 0/);
});

test('EJS partial and frontend controller are CSP-safe with zero inline JS handlers', () => {
  const ejs = fs.readFileSync(path.join(ROOT, 'views/partials/seo-fix-engine-wave2-sheet.ejs'), 'utf8');
  assert.doesNotMatch(ejs, /\son(click|change|submit|input)=/i);
  assert.match(ejs, /data-seo-w2-action="preview"/);
  assert.match(ejs, /\/js\/seo-fix-engine-wave2\.js/);

  const js = fs.readFileSync(path.join(ROOT, 'public/js/seo-fix-engine-wave2.js'), 'utf8');
  assert.match(js, /addEventListener\('click'/);
  assert.match(js, /\/api\/seo\/fix-engine\/v2\/one-button/);
});

test('WordPress REST adapter enforces Ship Dark, captures rollback snapshot, and supports rollback', async () => {
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if ((init.method || 'GET') === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 42, title: { raw: 'Old Title' }, status: 'publish', content: { raw: 'Old' }, meta: {} }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: 42, link: 'https://bluegrass-test.example/roof-repair-richmond-ky/' }),
    };
  };

  const conn = { site_url: 'https://bluegrass-test.example', push_enabled: 0, rollback_enabled: 1 };
  assert.equal(isLivePushAllowed(conn, { SEO_WP_PUSH_ENABLED: '0' }), false);

  const darkAdapter = createWordPressRestAdapter({ fetchImpl: fakeFetch, env: { SEO_WP_PUSH_ENABLED: '0' } });
  const blocked = await darkAdapter.applyAction(
    { action_type: 'upsert_page', target_id: 42, title: 'New Title', content: 'Updated' },
    conn,
    { mode: 'apply' },
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'ship_dark_push_disabled');
  assert.equal(calls.length, 0);

  const liveAdapter = createWordPressRestAdapter({ fetchImpl: fakeFetch, env: { SEO_WP_PUSH_ENABLED: '1' } });
  const applied = await liveAdapter.applyAction(
    { action_type: 'upsert_page', target_id: 42, title: 'New Title', content: 'Updated' },
    { ...conn, push_enabled: 1 },
    { mode: 'apply' },
  );
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.external_id, '42');
  assert.equal(applied.rollback_snapshot.previous.title, 'Old Title');

  const rb = await liveAdapter.rollbackAction(applied.rollback_snapshot, { ...conn, push_enabled: 1 });
  assert.equal(rb.ok, true);
  assert.equal(calls.at(-1).body.title, 'Old Title');
});

test('Adapter registry lists and resolves wordpress_rest, static_export, gbp_draft', () => {
  assert.deepEqual(listAdapters(), ['wordpress_rest', 'static_export', 'gbp_draft']);
  assert.equal(getAdapter('static_export').type, 'static_export');
  assert.equal(getAdapter('gbp_draft').type, 'gbp_draft');
  assert.throws(() => getAdapter('unknown_cms'), /unknown_seo_adapter/);
});

test('GEO factory builds /llms.txt, schema @graph, AI-Overview score, and Service x City draft', () => {
  const llms = buildLlmsTxt(TEST_BRAND);
  assert.match(llms, /# Bluegrass Test Services LLC/);
  assert.match(llms, /Richmond, KY/);

  const draft = buildServiceCityDraft({
    ...TEST_BRAND,
    city: 'Richmond',
    state: 'KY',
    serviceName: 'Roof Repair',
    neighborhoods: ['Gibson Bay', 'Boonesborough'],
    faqs: [{ question: 'Do you inspect storm damage?', answer: 'Yes, we document findings on site.' }],
  });
  assert.equal(draft.slug, 'roof-repair-richmond-ky');
  assert.equal(draft.status, 'draft');
  assert.equal(draft.cost_cents, null);
  assert.ok(draft.seo_title.length <= 60);
  assert.equal(draft.ai_overview_score.pass, true);
  assert.equal(draft.schema_json_ld['@graph'].length, 3);

  const fluffScore = scoreAiOverviewAnswer('Best in class #1 synergy!', { city: 'Richmond', serviceName: 'Roof Repair' });
  assert.equal(fluffScore.pass, false);
  assert.ok(fluffScore.issues.includes('promotional_fluff_detected'));

  const graph = buildLocalSchemaGraph({ ...TEST_BRAND, geo: { latitude: 37.7479, longitude: -84.2947 } });
  assert.equal(graph['@graph'][0].geo['@type'], 'GeoCoordinates');
});

test('Job-to-SEO Flywheel flags missing photos and drafts 3 assets when photos exist', () => {
  const noPhotoPack = buildJobFlywheelPack({
    ...TEST_SCOPE,
    job: { id: 901, city: 'Richmond', state: 'KY', service_name: 'Chimney Flashing Repair' },
    photos: [],
    brand: TEST_BRAND,
  });
  assert.equal(noPhotoPack.needs_real_photos, true);
  assert.equal(noPhotoPack.drafts.length, 3);
  assert.equal(noPhotoPack.drafts[0].status, 'draft');
  assert.ok(noPhotoPack.drafts[0].publish_blocker);

  const withPhotoPack = buildJobFlywheelPack({
    ...TEST_SCOPE,
    job: { id: 902, city: 'Lexington', state: 'KY', service_name: 'Metal Roof Repair', customer_first_name: 'Alex' },
    photos: [{ id: 55, url: 'https://bluegrass-test.example/photo-55.jpg', caption: 'Completed ridge cap' }],
    brand: TEST_BRAND,
  });
  assert.equal(withPhotoPack.needs_real_photos, false);
  assert.deepEqual(withPhotoPack.photo_ids, [55]);
  assert.match(withPhotoPack.drafts[2].body, /Hi Alex,/);
});

test('Live Verifier checks 200, 301 Location, title <= 60, og:image, and JSON-LD', async () => {
  const fakeFetch = async (url) => {
    if (url.endsWith('/old-page/')) {
      return { status: 301, headers: new Map([['location', '/new-page/']]) };
    }
    return {
      status: 200,
      headers: new Map(),
      text: async () => `
        <html><head>
          <title>Roof Repair in Richmond, KY | Bluegrass Test</title>
          <meta property="og:image" content="https://bluegrass-test.example/og.jpg" />
          <script type="application/ld+json">{"@type":"FAQPage"}</script>
        </head><body>Roofing services</body></html>
      `,
    };
  };

  const report = await verifyLiveTargets([
    { url: 'https://bluegrass-test.example/old-page/', expect_status: 301, expect_location: '/new-page/' },
    {
      url: 'https://bluegrass-test.example/roof-repair-richmond-ky/',
      expect_status: 200,
      check_title_max: 60,
      require_og_image: true,
      require_schema_types: ['FAQPage'],
    },
  ], { fetchImpl: fakeFetch });

  assert.equal(report.overall_status, 'pass');
  assert.equal(report.failed_count, 0);
  assert.equal(report.passed_count, 6);
});

test('IndexNow enforces Ship Dark and static export bundle generates htaccess + llms.txt + GSC queue', async () => {
  const payload = buildIndexNowPayload({
    domain: TEST_BRAND.domain,
    key: 'test-key-123',
    urls: ['https://bluegrass-test.example/roof-repair-richmond-ky/'],
  });
  assert.equal(payload.host, 'bluegrass-test.example');
  assert.equal(payload.urlList.length, 1);

  const blocked = await submitIndexNow(payload, { env: { SEO_INDEXNOW_ENABLED: '0' }, mode: 'apply' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error, 'ship_dark_indexnow_disabled');

  const live = await submitIndexNow(payload, {
    env: { SEO_INDEXNOW_ENABLED: '1' },
    mode: 'apply',
    fetchImpl: async () => ({ status: 200 }),
  });
  assert.equal(live.ok, true);
  assert.equal(live.submitted, true);

  const ht = buildHtaccessRules({ redirects: [{ from: '/old-gutter/', to: '/gutter-and-drainage/' }] });
  assert.match(ht, /Strict-Transport-Security/);
  assert.match(ht, /RewriteRule \^old-gutter\/\?\$/);

  const bundle = buildStaticApplyBundle({
    domain: TEST_BRAND.domain,
    llmsTxt: '# Test\n',
    redirects: [{ from: '/old/', to: '/new/' }],
    urls: ['https://bluegrass-test.example/new/'],
    indexNowKey: 'test-key-123',
  });
  assert.ok(bundle.files['llms.txt']);
  assert.ok(bundle.files['htaccess-seo-rules.txt']);
  assert.ok(bundle.files['gsc-indexing-queue.txt']);
});

test('MariaDB Wave 2 Store enforces tenant scope and blocks wp_job_log approval without real photos', async () => {
  const queries = [];
  const mockDb = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('FROM seo_job_flywheel_drafts') && sql.includes('WHERE id = ?')) {
        if (params[0] === 101) {
          return [[{ id: 101, draft_type: 'wp_job_log', needs_real_photos: 1, status: 'draft' }]];
        }
        return [[{ id: 102, draft_type: 'wp_job_log', needs_real_photos: 0, status: 'draft' }]];
      }
      if (sql.includes('FROM seo_site_connections')) {
        return [[{ id: 1, workspace_id: 1, project_id: 22, adapter_type: 'wordpress_rest', site_url: TEST_BRAND.domain, push_enabled: 0 }]];
      }
      return [{ insertId: 77 }];
    },
  };

  const store = createSeoFixEngineWave2Store(mockDb);
  await assert.rejects(() => store.getSiteConnection({ workspace_id: 1 }), /project_required/);

  const conn = await store.upsertSiteConnection({ ...TEST_SCOPE, site_url: TEST_BRAND.domain });
  assert.equal(conn.project_id, 22);

  await assert.rejects(
    () => store.approveFlywheelDraft({ ...TEST_SCOPE, draft_id: 101 }),
    /real_photos_required_before_approval/,
  );

  const okApprove = await store.approveFlywheelDraft({ ...TEST_SCOPE, draft_id: 102, approved_by: 7 });
  assert.equal(okApprove.ok, true);
  assert.equal(okApprove.status, 'approved');

  const vSave = await store.saveVerificationRun({
    ...TEST_SCOPE,
    target_url: TEST_BRAND.domain,
    overall_status: 'pass',
    passed_count: 4,
    failed_count: 0,
    checks: [],
  });
  assert.equal(vSave.id, 77);
});

test('One-Button Runner executes end-to-end dry_run, Ship Dark block, and live apply + verify', async () => {
  const fakeFetch = async (url, init = {}) => {
    if (url.includes('/wp-json/')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 88, link: 'https://bluegrass-test.example/roof-repair-richmond-ky/' }),
      };
    }
    return {
      status: 200,
      headers: new Map(),
      text: async () => '<title>Roof Repair Richmond KY | Bluegrass Test</title><meta property="og:image" content="https://bluegrass-test.example/og.jpg" />',
    };
  };

  const dry = await runOneButtonSeoFix({
    ...TEST_SCOPE,
    mode: 'dry_run',
    brand: TEST_BRAND,
    service_city_specs: [{ city: 'Richmond', state: 'KY', serviceName: 'Roof Repair' }],
    completed_job: { id: 500, city: 'Richmond', state: 'KY', service_name: 'Roof Repair' },
    photos: [{ id: 12, url: 'https://bluegrass-test.example/p12.jpg' }],
    verify_targets: [{ url: 'https://bluegrass-test.example/roof-repair-richmond-ky/', expect_status: 200, check_title_max: 60, require_og_image: true }],
  }, { fetchImpl: fakeFetch, env: { SEO_WP_PUSH_ENABLED: '0' } });

  assert.equal(dry.ok, true);
  assert.equal(dry.summary.service_city_drafts, 1);
  assert.equal(dry.summary.flywheel_drafts, 3);
  assert.equal(dry.summary.actions_previewed, 1);
  assert.equal(dry.summary.actions_applied, 0);
  assert.equal(dry.summary.verification_status, 'pass');

  const live = await runOneButtonSeoFix({
    ...TEST_SCOPE,
    mode: 'apply',
    confirm_apply: true,
    connection: { site_url: TEST_BRAND.domain, push_enabled: 1 },
    brand: TEST_BRAND,
    service_city_specs: [{ city: 'Richmond', state: 'KY', serviceName: 'Roof Repair' }],
    verify_targets: [{ url: 'https://bluegrass-test.example/roof-repair-richmond-ky/', expect_status: 200 }],
  }, { fetchImpl: fakeFetch, env: { SEO_WP_PUSH_ENABLED: '1' } });

  assert.equal(live.ok, true);
  assert.equal(live.summary.actions_applied, 1);
  assert.equal(live.summary.verification_status, 'pass');
});

test('MCP handler (7 tools) and Fastify plugin enforce 400 project_required and execute all Wave 2 endpoints', async () => {
  const mcp = createSeoFixEngineMcpHandler({ env: { SEO_WP_PUSH_ENABLED: '0' } });
  assert.equal(mcp.tools.length, 7);
  await assert.rejects(() => mcp.invoke('seo.one_button_run', { workspace_id: 1 }), /project_required/);

  const ob = await mcp.invoke('seo.one_button_run', {
    ...TEST_SCOPE,
    mode: 'dry_run',
    brand: TEST_BRAND,
    service_city_specs: [{ city: 'Lexington', state: 'KY', serviceName: 'Gutter Installation' }],
  });
  assert.equal(ob.ok, true);
  assert.equal(ob.triggered_by, 'ai_agent');
  assert.equal(ob.summary.service_city_drafts, 1);

  const routes = new Map();
  const mockFastify = {
    get: (p, fn) => routes.set(`GET ${p}`, fn),
    post: (p, fn) => routes.set(`POST ${p}`, fn),
  };
  await seoFixEngineWave2Plugin(mockFastify, { env: { SEO_WP_PUSH_ENABLED: '0' } });

  const makeReply = () => {
    const out = { codeVal: 200, payload: null };
    return {
      code(c) { out.codeVal = c; return this; },
      send(p) { out.payload = p; return p; },
      _out: out,
    };
  };

  const badReply = makeReply();
  await routes.get('GET /api/seo/fix-engine/v2/status')({ query: {} }, badReply);
  assert.equal(badReply._out.codeVal, 400);
  assert.deepEqual(badReply._out.payload, { error: 'project_required' });

  const okReply = makeReply();
  const statusRes = await routes.get('GET /api/seo/fix-engine/v2/status')(
    { auth: { user: { workspace_id: 1, project_id: 22 } } },
    okReply,
  );
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.wp_push_enabled, false);
  assert.equal(statusRes.mcp_tools.length, 7);

  const exportRes = await routes.get('POST /api/seo/fix-engine/v2/export-bundle')(
    { body: { ...TEST_SCOPE, domain: TEST_BRAND.domain, llmsTxt: '# Test\n' } },
    makeReply(),
  );
  assert.equal(exportRes.ok, true);
  assert.ok(exportRes.bundle.files['htaccess-seo-rules.txt']);
});
