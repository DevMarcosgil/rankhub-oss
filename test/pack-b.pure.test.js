import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as engine from '../src/future/pack-b-engine.js';
import { mountPackB } from '../src/future/mount-pack-b.js';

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

test('Pack B dark flags all default OFF', () => {
  for (const flag of Object.keys(engine.PACK_B_FLAGS)) {
    assert.equal(engine.isPackBFlagEnabled(flag, {}), false, `${flag} must default OFF`);
  }
});

test('Pack B strictly blocks "Can\'t make" parked rows and classifies Missing buildable rows', () => {
  const imported = engine.importFutureRegisterJson([
    { id: 'JN-01', lane: 'jobnimbus', title: 'Custom Board Rules', status: 'Missing — code not built' },
    { id: 'FC-01', lane: 'firecrawl', title: 'Structured Extract', status: 'Missing — code not built' },
    { id: 'PK-99', lane: 'companycam', title: 'Hardware LiDAR Scanner', status: "Can't make — hardware required" }
  ]);
  assert.equal(imported.buildable.length, 2);
  assert.equal(imported.parked.length, 1);
  assert.throws(
    () => engine.assertNotParked({ status: "Can't make — owner parked" }),
    /cannot_build_parked_row/
  );
});

test('Pack B Firecrawl dark queue, Bluebeam slip-sheeting, CompanyCam checklists, and Semrush gap', () => {
  const fc = engine.queueFirecrawlJob({ jobMode: 'extract', targetUrl: 'https://ops.example.com', env: {} });
  assert.equal(fc.status, 'queued_dark');
  assert.equal(fc.liveCrawlEnabled, false);

  const set = engine.slipSheetRevisionSet({
    existingSheets: [{ sheetNumber: 'A1.0', title: 'Roof Plan' }, { sheetNumber: 'A2.0', title: 'Elevations' }],
    incomingSheets: [{ sheetNumber: 'A1.0', title: 'Roof Plan Revised' }, { sheetNumber: 'A3.0', title: 'Details' }],
    nextRevisionLabel: 'Rev 1'
  });
  assert.deepEqual(set.replacedSheetNumbers, ['A1.0']);
  assert.equal(set.sheets.length, 3);

  const checklist = engine.buildPhotoChecklist({
    title: 'Tear-off Verification',
    items: [{ label: 'Decking', required: true, completed: true }, { label: 'Underlayment', required: true, completed: false }]
  });
  assert.equal(checklist.completionPct, 50);

  const gap = engine.buildKeywordGapReport({
    domainPrimary: 'ops.example.com',
    competitorDomains: ['rival.example'],
    primaryKeywords: ['tree removal beattyville'],
    competitorKeywords: ['tree removal beattyville', 'stump grinding ky', 'emergency tree service']
  });
  assert.deepEqual(gap.missingKeywords, ['stump grinding ky', 'emergency tree service']);
});

test('Pack B zero invented prices on Roofr/Jobber/Estimating extensions', () => {
  const ext = engine.buildLaneExtension({
    lane: 'roofr',
    extensionKind: 'waste_preset',
    title: 'Hip Roof Waste Template'
  });
  assert.equal(ext.unitPriceCents, null);
  assert.equal(ext.status, 'draft');
});

test('Pack B route integration: 401 unauth, 403 money.view, 400 parked row, and 404 cross-workspace isolation', async () => {
  const app = createMockApp();
  let currentScope = null;
  mountPackB(app, { getScope: () => currentScope, env: {} });

  const unauth = await app.invoke('POST', '/api/pack-b/firecrawl/jobs', { body: { targetUrl: 'https://ops.example.com' } });
  assert.equal(unauth.statusCode, 401);

  currentScope = { workspaceId: 1, projectId: 10, canMoney: false };
  const moneyDenied = await app.invoke('POST', '/api/pack-b/money/extensions', {
    body: { lane: 'roofr', extensionKind: 'pricing', title: 'Shingle Bundle' }
  });
  assert.equal(moneyDenied.statusCode, 403);

  const parkedDenied = await app.invoke('POST', '/api/pack-b/register/activate', {
    body: { status: "Can't make — parked" }
  });
  assert.equal(parkedDenied.statusCode, 400);
  assert.equal(parkedDenied.payload.error, 'cannot_build_parked_row');

  const createdJob = await app.invoke('POST', '/api/pack-b/firecrawl/jobs', {
    body: { jobMode: 'map', targetUrl: 'https://ops.example.com' }
  });
  assert.equal(createdJob.statusCode, 201);
  const jobId = createdJob.payload.job.id;

  // Cross-workspace isolation must return 404
  currentScope = { workspaceId: 2, projectId: 10, canMoney: true };
  const crossWs = await app.invoke('GET', '/api/pack-b/firecrawl/jobs/:id', { params: { id: String(jobId) } });
  assert.equal(crossWs.statusCode, 404);
});

test('Pack B compliance: zero forbidden brand strings, zero inline JS, CSS tokens only, safe MariaDB DDL', () => {
  const forbiddenA = ['W', 'S', 'G'].join('');
  const forbiddenB = ['White', 'Services', 'Group'].join(' ');
  const files = [
    'migrations/660-pack-b-lane-registry-and-parked-guard.sql',
    'migrations/661-pack-b-firecrawl-and-field-extensions.sql',
    'migrations/662-pack-b-cam-seo-roofr-jobber-extensions.sql',
    'src/future/pack-b-engine.js',
    'src/future/mount-pack-b.js',
    'public/pack-b.css',
    'views/partials/pack-b-future-lanes.ejs',
    'docs/PACK-B-WIRING.md'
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
