import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as engine from '../src/seo/pack-c-ai-seo-engine.js';
import { mountPackC } from '../src/seo/mount-pack-c.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createMockApp() {
  const routes = new Map();
  const register = (method) => (url, handler) => routes.set(`${method} ${url}`, handler);
  return {
    get: register('GET'),
    post: register('POST'),
    async invoke(method, url, { body = {}, params = {}, query = {}, headers = {} } = {}) {
      const handler = routes.get(`${method} ${url}`);
      if (!handler) throw new Error(`Route not found: ${method} ${url}`);
      let statusCode = 200;
      let payload = null;
      const reply = {
        code(c) { statusCode = c; return this; },
        send(p) { payload = p; return this; }
      };
      await handler({ body, params, query, headers }, reply);
      return { statusCode, payload };
    }
  };
}

test('Pack C dark flags default OFF', () => {
  assert.equal(engine.isPackCFlagEnabled('PACK_C_INDEXNOW_PUSH', {}), false);
  assert.equal(engine.isPackCFlagEnabled('PACK_C_GBP_AI_PUBLISH', {}), false);
  assert.equal(engine.isPackCFlagEnabled('PACK_C_OPTIMIZER_AUTO_APPLY', {}), false);
});

test('Pack C rejects unverified sources and missing baselines', () => {
  assert.throws(() => engine.assertRealSource('guessed_estimate'), /unverified_source_label_required/);
  assert.throws(() => engine.assertBaselinePresent(null), /baseline_required_before_build/);
});

test('Pack C AISEO-001 query fan-out computes uncovered gaps accurately', () => {
  const map = engine.buildQueryFanoutMap({
    baselineId: 10,
    seedQuery: 'roof repair beattyville ky',
    aiEngine: 'perplexity',
    subQueries: ['metal roof leak repair', 'emergency tarp service', 'shingle replacement'],
    coveredUrls: [{ query: 'metal roof leak repair', url: 'https://example.com/metal' }],
    sourceLabel: 'dataforseo'
  });
  assert.equal(map.ideaCode, 'AISEO-001');
  assert.deepEqual(map.gapQueries, ['emergency tarp service', 'shingle replacement']);
});

test('Pack C AISEO-053 GBP audit stays draft-only and uses placeholder wording', () => {
  const audit = engine.auditGbpAsAiSource({
    baselineId: 11,
    gbpProfile: { businessName: 'Central Roof', phone: '(555) 010-0100' },
    sourceLabel: 'site_content'
  });
  assert.equal(audit.publishStatus, 'draft_only');
  assert.equal(audit.autoPublishAllowed, false);
  assert.equal(audit.missingFields.length, 6);
  assert.equal(audit.draftFixes[0].proposedValue, '[NEEDS YOUR WORDING]');
});

test('Pack C AISEO-037/038 citation tiering and AISEO-042 entity home base', () => {
  assert.equal(engine.classifyCitationTier('kentucky.gov'), 'tier_1');
  assert.equal(engine.classifyCitationTier('localchamber.org'), 'tier_2');
  assert.equal(engine.classifyCitationTier('randomblog.net'), 'tier_3');

  const entity = engine.buildEntityHomeBase({
    baselineId: 12,
    canonicalUrl: 'https://ops.example.com/',
    entityName: 'Central Tree',
    sameAsUrls: ['https://facebook.com/centraltree', 'https://facebook.com/centraltree', 'not-a-url'],
    sourceLabel: 'site_content'
  });
  assert.deepEqual(entity.sameAsUrls, ['https://facebook.com/centraltree']);
  assert.equal(entity.schemaJsonLd['@id'], 'https://ops.example.com/#organization');
});

test('Pack C IndexNow queues dark by default', () => {
  const queued = engine.queueIndexNowUrl({ targetUrl: 'https://ops.example.com/services', env: {} });
  assert.equal(queued.status, 'queued_dark');
  assert.equal(queued.livePushEnabled, false);
});

test('Pack C route integration: 401 unauthenticated, baseline-before-build, and 404 cross-workspace isolation', async () => {
  const app = createMockApp();
  let currentScope = null;
  mountPackC(app, { getScope: () => currentScope, env: {} });

  const unauth = await app.invoke('POST', '/api/pack-c/baselines', { body: {} });
  assert.equal(unauth.statusCode, 401);

  currentScope = { workspaceId: 1, projectId: 100 };
  const noBase = await app.invoke('POST', '/api/pack-c/fanout', {
    body: { baselineId: 999, seedQuery: 'tree removal', sourceLabel: 'search_console' }
  });
  assert.equal(noBase.statusCode, 400);
  assert.equal(noBase.payload.error, 'baseline_required_before_build');

  const createdBase = await app.invoke('POST', '/api/pack-c/baselines', {
    body: { categorySlug: 'query_fanout', ideaCode: 'AISEO-001', metricName: 'impressions', metricValue: 120, sourceLabel: 'search_console' }
  });
  assert.equal(createdBase.statusCode, 201);
  const baseId = createdBase.payload.baseline.id;

  const createdFanout = await app.invoke('POST', '/api/pack-c/fanout', {
    body: { baselineId: baseId, seedQuery: 'tree removal', subQueries: ['stump grinding'], sourceLabel: 'search_console' }
  });
  assert.equal(createdFanout.statusCode, 201);

  // Cross-workspace isolation returns 404
  currentScope = { workspaceId: 2, projectId: 100 };
  const crossWs = await app.invoke('GET', '/api/pack-c/baselines/:id', { params: { id: String(baseId) } });
  assert.equal(crossWs.statusCode, 404);
});

test('Pack C compliance: zero forbidden brand strings, zero inline JS, CSS tokens only, safe MariaDB DDL', () => {
  const forbiddenA = ['W', 'S', 'G'].join('');
  const forbiddenB = ['White', 'Services', 'Group'].join(' ');
  const files = [
    'migrations/670-pack-c-aiseo-baselines-and-fanout.sql',
    'migrations/671-pack-c-gbp-ai-and-mentions.sql',
    'migrations/672-pack-c-inbuild-and-categories.sql',
    'src/seo/pack-c-ai-seo-engine.js',
    'src/seo/mount-pack-c.js',
    'public/pack-c.css',
    'views/partials/pack-c-ai-seo-hub.ejs',
    'docs/PACK-C-WIRING.md'
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.equal(content.includes(forbiddenA), false, `Forbidden token in ${rel}`);
    assert.equal(content.toLowerCase().includes(forbiddenB.toLowerCase()), false, `Forbidden phrase in ${rel}`);
    if (rel.endsWith('.sql')) {
      assert.equal(/\bDROP\b/i.test(content), false, `DROP in ${rel}`);
      assert.equal(/\bCHARSET\b|\bCOLLATE\b/i.test(content), false, `CHARSET/COLLATE in ${rel}`);
    }
    if (rel.endsWith('.ejs')) {
      assert.equal(/\bonclick=|\bonchange=|\bonsubmit=|<script\b/i.test(content), false, `Inline JS in ${rel}`);
    }
    if (rel.endsWith('.css')) {
      const outsideRoot = content.replace(/:root\s*\{[\s\S]*?\}/g, '');
      assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(outsideRoot), false, `Raw hex outside :root in ${rel}`);
    }
  }
});
