import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as bluebeam from '../src/parity/pack-a-bluebeam-engine.js';
import * as lanes from '../src/parity/pack-a-lanes-engine.js';
import { mountPackA } from '../src/parity/mount-pack-a.js';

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

test('Pack A Bluebeam two-point & typed scale calibration + multi-viewport resolution', () => {
  const twoPt = bluebeam.calibrateTwoPointScale({
    pointA: { x: 0, y: 0 },
    pointB: { x: 100, y: 0 },
    knownDistance: 10,
    unit: 'ft',
    pageStart: 1,
    pageEnd: 2
  });
  assert.equal(twoPt.pixelsPerUnit, 10);

  const vpScale = bluebeam.calibrateTypedScale({
    paperInches: 0.25,
    realUnits: 1,
    dpi: 72,
    unit: 'ft',
    pageStart: 1,
    pageEnd: 1,
    viewportName: 'Detail Inset',
    viewportBounds: { x: 500, y: 500, width: 200, height: 200 }
  });
  assert.equal(vpScale.pixelsPerUnit, 18);

  const pickedInset = bluebeam.resolveScaleForPoint([twoPt, vpScale], 1, { x: 550, y: 550 });
  assert.equal(pickedInset.viewportName, 'Detail Inset');
  const pickedSheet = bluebeam.resolveScaleForPoint([twoPt, vpScale], 1, { x: 50, y: 50 });
  assert.equal(pickedSheet.pixelsPerUnit, 10);
});

test('Pack A Bluebeam length, sloped area with cutouts, centroid, summary, CSV/XML export & import', () => {
  const len = bluebeam.measurePolylineLength({
    points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }],
    pixelsPerUnit: 10,
    slopeRise: 6,
    slopeRun: 12,
    unit: 'ft'
  });
  assert.equal(len.measuredValue, 15);
  assert.ok(len.slopedValue > 16.7 && len.slopedValue < 16.8);

  const area = bluebeam.measureAreaPolygon({
    points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }],
    cutouts: [[{ x: 10, y: 10 }, { x: 30, y: 10 }, { x: 30, y: 30 }, { x: 10, y: 30 }]],
    pixelsPerUnit: 10,
    unit: 'sq ft'
  });
  assert.equal(area.grossValue, 100);
  assert.equal(area.cutoutValue, 4);
  assert.equal(area.measuredValue, 96);
  assert.deepEqual(area.centroid, { x: 50, y: 50 });

  const markups = [
    { subject: 'Main Roof', markupType: 'area', pageNumber: 1, measuredValue: 96, slopedValue: 96, unit: 'sq ft', statusValue: 'open' },
    { subject: 'Pipe Boots', markupType: 'count', pageNumber: 1, countValue: 4, unit: 'ea', statusValue: 'accepted' }
  ];
  const summary = bluebeam.summarizeMeasurementsBySubject(markups);
  assert.equal(summary.length, 2);
  const xml = bluebeam.exportTakeoffXml('Sheet A1', markups);
  const reimported = bluebeam.parseBluebeamImportPayload(xml);
  assert.equal(reimported.length, 2);
  assert.equal(reimported[0].subject, 'Main Roof');

  const csv = bluebeam.exportTakeoffCsv(markups);
  assert.ok(csv.includes('Main Roof'));
});

test('Pack A Bluebeam undo stack & print batch page ranges', () => {
  const stack = bluebeam.createUndoStack();
  stack.record({ op: 'add', id: 1 });
  stack.record({ op: 'add', id: 2 });
  assert.equal(stack.undo().id, 2);
  assert.equal(stack.redo().id, 2);

  const plan = bluebeam.buildPrintBatchPlan({ totalPages: 6, pageRange: '1,3-5', includeMarkups: false });
  assert.deepEqual(plan.pages, [1, 3, 4, 5]);
  assert.equal(plan.includeMarkups, false);
});

test('Pack A dark flags default OFF & zero invented prices in JobNimbus/Cotality', () => {
  for (const flag of Object.keys(lanes.PACK_A_FLAGS)) {
    assert.equal(lanes.isFlagEnabled(flag, {}), false, `${flag} must default OFF`);
  }

  const fin = lanes.computeFinancialSummaryCents({ invoicedTotalCents: 250000, collectedTotalCents: 100000 });
  assert.equal(fin.balanceDueCents, 150000);
  assert.equal(fin.costTotalCents, null);
  assert.equal(fin.grossProfitCents, null);

  const scope = lanes.buildCotalityScope({
    sectionCode: 'S8',
    partNumber: 2,
    title: 'Decking Inspection',
    lineItems: [{ description: 'OSB Sheet Replacement', unit: 'sheet', quantity: 4 }]
  });
  assert.equal(scope.lineItems[0].unitPriceCents, null);
  assert.equal(scope.subtotalCents, null);
  assert.ok(scope.xactimateExportStatus.includes('SKIPPED-BLOCKED'));
});

test('Pack A Semrush honest-limit report & CompanyCam GBP conflict detector', () => {
  const report = lanes.normalizeDataForSeoReport({
    reportKind: 'backlinks',
    targetValue: 'ops.example.com',
    rawMetrics: { referringDomains: 42, unavailableMetric: null }
  });
  assert.deepEqual(report.metrics, { referringDomains: 42 });
  assert.ok(report.providerLimitNote.includes('DataForSEO'));

  const check = lanes.detectGbpSyncConflicts(
    { phone: '(555) 010-0100', hours: 'Mon-Fri 8-5' },
    { phone: '(555) 010-0100', hours: 'Mon-Sat 8-5' }
  );
  assert.equal(check.hasConflicts, true);
  assert.equal(check.conflicts.length, 1);
  assert.equal(check.liveSyncEnabled, false);
});

test('Pack A route integration: 401 unauth, 403 money.view, and 404 cross-workspace isolation', async () => {
  const app = createMockApp();
  let currentScope = null;
  mountPackA(app, { getScope: () => currentScope, env: {} });

  const unauth = await app.invoke('POST', '/api/pack-a/takeoff/documents', { body: { title: 'Roof Plan' } });
  assert.equal(unauth.statusCode, 401);

  currentScope = { workspaceId: 1, projectId: 10, canMoney: false };
  const forbidden = await app.invoke('POST', '/api/pack-a/money/financial-summary', { body: { jobId: 7 } });
  assert.equal(forbidden.statusCode, 403);

  const created = await app.invoke('POST', '/api/pack-a/takeoff/documents', { body: { title: 'Roof Plan' } });
  assert.equal(created.statusCode, 201);
  const docId = created.payload.document.id;

  // Cross-workspace access must return 404
  currentScope = { workspaceId: 2, projectId: 10, canMoney: true };
  const crossWs = await app.invoke('GET', '/api/pack-a/takeoff/documents/:id', { params: { id: String(docId) } });
  assert.equal(crossWs.statusCode, 404);

  // Authorized money.view succeeds
  const moneyOk = await app.invoke('POST', '/api/pack-a/money/financial-summary', {
    body: { jobId: 7, invoicedTotalCents: 100000, collectedTotalCents: 40000 }
  });
  assert.equal(moneyOk.statusCode, 201);
  assert.equal(moneyOk.payload.summary.balanceDueCents, 60000);
});

test('Pack A compliance: zero forbidden brand strings, zero inline JS, CSS tokens only, safe MariaDB DDL', () => {
  const forbiddenA = ['W', 'S', 'G'].join('');
  const forbiddenB = ['White', 'Services', 'Group'].join(' ');
  const files = [
    'migrations/650-pack-a-bluebeam-takeoff-markups.sql',
    'migrations/651-pack-a-jobber-booking-client-hub.sql',
    'migrations/652-pack-a-crm-jn-cotality-parity.sql',
    'migrations/653-pack-a-seo-cam-roofr-parity.sql',
    'src/parity/pack-a-bluebeam-engine.js',
    'src/parity/pack-a-lanes-engine.js',
    'src/parity/mount-pack-a.js',
    'public/pack-a.css',
    'public/pack-a.js',
    'views/partials/pack-a-bluebeam-takeoff.ejs',
    'views/partials/pack-a-jobber-hub.ejs',
    'views/partials/pack-a-parity-console.ejs',
    'docs/PACK-A-WIRING.md'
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
