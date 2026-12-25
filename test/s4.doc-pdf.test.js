// SEO lane S4, pure parts (no database): the view document, the server PDF, white-label, share-link rules, Excel/CSV
// tables, and the Looker Studio connector script (Code.gs) run against stubs of the Apps Script services.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { PDFDocument } from '@cantoo/pdf-lib';
import { docFromReport, docFromTool, docTables, fit, brandOf, cleanCell, CAPS } from '../src/engines/view-doc.js';
import { docPdf } from '../src/engines/doc-pdf.js';
import { shareableTool, clampDays, newViewToken, hashViewToken, MAX_DAYS, DEFAULT_DAYS } from '../src/engines/view-share.js';
import { xlsxBuffer } from '../src/util/xlsx.js';
import { DATASETS } from '../src/api/looker.js';

const rows = (n) => Array.from({ length: n }, (_, i) => ({ keyword: `roof repair ${i} — café \u{1F600}`, pos: i + 1, vol: 1000 - i, url: `https://site.example/${'segment-'.repeat(15)}${i}` }));
const vmWith = (n) => ({ state: 'ok', kpis: [{ label: 'Tracked', value: 12, sub: 'keywords' }, { label: 'Avg position', value: 4.2 }], tables: [{ title: 'Rankings', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'pos', label: 'Position', align: 'right' }, { key: 'vol', label: 'Volume', align: 'right', kind: 'int' }, { key: 'url', label: 'URL' }], rows: rows(n) }], source: { name: 'RankHub rank_runs', fetchedAt: new Date('2026-10-17T10:00:00Z'), cost: 0.04 }, computed: 'Median of the last 7 days.' });
const toolDoc = (n = 5, brand = null) => docFromTool({ toolkit: { title: 'SEO' }, tool: { title: 'Position Tracking' }, project: { name: 'CRR', domain: 'acmeroofing.example' }, vm: vmWith(n), brand, generatedAt: new Date('2026-10-17T12:00:00Z') });

test('docFromTool keeps plain values, caps rows, and carries source and the computed note', () => {
  const d = toolDoc(500);
  assert.equal(d.sections.length, 1);
  assert.equal(d.sections[0].tables[0].rows.length, CAPS.rows);
  assert.equal(d.sections[0].tables[0].total, 500);
  assert.equal(d.sections[0].source.name, 'RankHub rank_runs');
  assert.equal(d.sections[0].source.fetchedAt, '2026-10-17T10:00:00.000Z');
  assert.equal(d.sections[0].computed, 'Median of the last 7 days.');
  assert.equal(JSON.parse(JSON.stringify(d)).title, 'Position Tracking');
  assert.equal(cleanCell({ a: 1 }), '{"a":1}'); assert.equal(cleanCell(NaN), null); assert.equal(cleanCell(''), null); assert.equal(cleanCell([1, 'b']), '1, b');
});

test('fit() halves rows until the document is under the byte cap', () => {
  const d = toolDoc(200);
  const before = JSON.stringify(d).length;
  fit(d, Math.floor(before / 3));
  assert.ok(JSON.stringify(d).length < before);
  assert.ok(d.sections[0].tables[0].rows.length < 200 && d.sections[0].tables[0].rows.length >= 5);
  assert.equal(d.sections[0].tables[0].total, 200, 'the true row count is still reported');
});

test('docPdf writes a valid multi-page PDF; hostile text cannot break encoding or overflow', async () => {
  const small = await PDFDocument.load(await docPdf(toolDoc(3)));
  const big = await PDFDocument.load(await docPdf(toolDoc(400)));
  assert.equal(small.getPageCount(), 1);
  assert.ok(big.getPageCount() >= 2, `${big.getPageCount()} pages`);
  assert.match(big.getTitle(), /Position Tracking/);
  const buf = await docPdf(toolDoc(2));
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  // an empty report and a section that failed still render
  const empty = await docPdf({ v: 1, title: 'Empty', subtitle: '', brand: null, generatedAt: '2026-10-17T00:00:00Z', period: '', sections: [] });
  assert.equal(empty.subarray(0, 5).toString(), '%PDF-');
  const failed = docFromReport({ report: { name: 'R' }, widgets: [{ toolkit: 'SEO', title: 'W', vm: { state: 'error', message: 'Could not load: boom → x' } }], project: null, brand: null, generatedAt: new Date() });
  assert.equal((await docPdf(failed)).subarray(0, 5).toString(), '%PDF-');
});

test('white label: the brand name and colour replace RankHub on the PDF and the document, only on a plan that allows it', async () => {
  assert.equal(brandOf({ name: 'Acme', settings: { brandColor: '#123456', logoUrl: 'https://acme.example/l.png' } }, { whiteLabel: false }), null);
  const b = brandOf({ name: 'Acme', settings: JSON.stringify({ brandColor: '#123456', logoUrl: 'https://acme.example/l.png' }) }, { whiteLabel: true });
  assert.deepEqual(b, { name: 'Acme', color: '#123456', logoUrl: 'https://acme.example/l.png' });
  assert.equal(brandOf({ name: 'A', settings: { brandColor: 'red', logoUrl: 'javascript:x' } }, { whiteLabel: true }).color, '', 'a non-hex colour is dropped');
  assert.equal(brandOf({ name: 'A', settings: { logoUrl: 'javascript:alert(1)' } }, { whiteLabel: true }).logoUrl, '', 'only https logos');
  const pdf = await PDFDocument.load(await docPdf(toolDoc(2, b)), { updateMetadata: false });
  assert.equal(pdf.getCreator(), 'Acme');
  assert.equal(pdf.getProducer(), 'RankHub');
});

test('docTables feeds the Excel writer with unique sheet names; the workbook is a zip', () => {
  const d = docFromReport({ report: { name: 'R' }, widgets: [{ toolkit: 'SEO', title: 'Alpha', vm: vmWith(3) }, { toolkit: 'SEO', title: 'Alpha', vm: vmWith(2) }], project: null, brand: null, generatedAt: new Date() });
  const t = docTables(d);
  assert.equal(t.length, 4, "a key-figures sheet and a table per widget");
  assert.equal(new Set(t.map((x) => x.name)).size, 4);
  assert.ok(t.every((x) => x.name.length <= 31));
  assert.equal(xlsxBuffer(t).subarray(0, 2).toString(), 'PK');
});

test('share rules: business apps and owner-only tools cannot be shared; days are clamped; tokens are 43 chars and hashed', () => {
  for (const k of ['seo/position-tracking', 'ai/visibility', 'local/map-rank', 'traffic/audience-overlap']) assert.equal(shareableTool(k), true, k);
  for (const k of ['crm/payments', 'field/jobs', 'books/profit-loss', 'pm/properties', 'concierge/requests', 'reports/my-reports', 'apps/agents', 'assets/list', 'local/gbp-audit', 'pr/contact-search', 'pr/media-lists']) assert.equal(shareableTool(k), false, k);
  assert.equal(clampDays(undefined), DEFAULT_DAYS); assert.equal(clampDays('abc'), DEFAULT_DAYS); assert.equal(clampDays(0), DEFAULT_DAYS);
  assert.equal(clampDays(7), 7); assert.equal(clampDays(99999), MAX_DAYS);
  const a = newViewToken(); const b = newViewToken();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/); assert.notEqual(a, b);
  assert.equal(hashViewToken(a).length, 64); assert.notEqual(hashViewToken(a), a);
});

// ---------- Looker Studio connector (integrations/looker-studio/Code.gs) ----------
function loadConnector({ responses }) {
  const calls = []; const props = {};
  const chain = (target) => new Proxy(function () {}, { get: (_, k) => (k === 'build' ? () => target : k === 'then' ? undefined : (...args) => { target.log.push([k, ...args]); return chain(target); }), apply: () => chain(target) });
  const mk = () => { const t = { log: [] }; return chain(t); };
  const newFields = () => {
    const fieldList = [];
    const fieldProxy = (f) => { const p = new Proxy({}, { get: (_, k) => (...a) => { f.set[k.replace(/^set/, '').replace(/^./, (c) => c.toLowerCase())] = a[0]; return p; } }); return p; };
    return { newDimension: () => { const f = { set: {} }; fieldList.push(f); return fieldProxy(f); }, newMetric: () => { const f = { set: {} }; fieldList.push(f); return fieldProxy(f); }, setDefaultDimension: () => {}, build: () => fieldList.map((f) => f.set), forIds: (ids) => ({ build: () => fieldList.filter((f) => ids.includes(f.set.id)).map((f) => f.set) }) };
  };
  const ctx = {
    console, JSON, encodeURIComponent, Object, String, Array,
    DataStudioApp: { createCommunityConnector: () => ({
      newAuthTypeResponse: () => { const r = {}; const p = new Proxy({}, { get: (_, k) => (k === 'build' ? () => r : (...a) => { r[k.replace(/^set/, '').replace(/^./, (c) => c.toLowerCase())] = a[0]; return p; }) }); return p; },
      AuthType: { KEY: 'KEY' }, FieldType: { TEXT: 'TEXT', NUMBER: 'NUMBER', YEAR_MONTH_DAY: 'YEAR_MONTH_DAY' }, AggregationType: { AVG: 'AVG', SUM: 'SUM' },
      getFields: newFields, getConfig: mk, newUserError: () => ({ setText(t) { this.text = t; return this; }, throwException() { throw new Error(this.text); } }),
    }) },
    PropertiesService: { getUserProperties: () => ({ getProperty: (k) => props[k] || null, setProperty: (k, v) => { props[k] = v; }, deleteProperty: (k) => { delete props[k]; } }) },
    UrlFetchApp: { fetch: (url, opts) => { calls.push({ url, opts }); const r = responses(url, opts); return { getResponseCode: () => r.status, getContentText: () => JSON.stringify(r.body) }; } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(new URL('../integrations/looker-studio/Code.gs', import.meta.url), 'utf8'), ctx);
  return { ctx, calls, props };
}

test('Code.gs: KEY auth validates against /api/v1/me and stores the key; wrong keys are refused', () => {
  const { ctx, calls, props } = loadConnector({ responses: (url, o) => (o.headers.Authorization === 'Bearer rh_good' ? { status: 200, body: { user: {} } } : { status: 401, body: {} }) });
  assert.equal(ctx.getAuthType().authType, 'KEY');
  assert.equal(ctx.setCredentials({ key: 'nope' }).errorCode, 'INVALID_CREDENTIALS');
  assert.equal(ctx.setCredentials({ key: 'rh_bad' }).errorCode, 'INVALID_CREDENTIALS');
  assert.equal(ctx.setCredentials({ key: 'rh_good' }).errorCode, 'NONE');
  assert.equal(props['rankhub.key'], 'rh_good');
  assert.equal(ctx.isAuthValid(), true);
  ctx.resetAuth();
  assert.equal(props['rankhub.key'], undefined);
  assert.ok(calls.every((c) => c.url.startsWith('https://ops.example.com/api/v1/')), 'only the RankHub API is called');
  assert.ok(calls.every((c) => c.opts.method === 'get'), 'read-only');
});

test('Code.gs getSchema/getData follow the server contract, send the date range and page until next_offset is null', () => {
  const schema = DATASETS.rankings.schema;
  const pages = [{ rows: [['20261017', 'a', 3], ['20261016', 'a', 4]], next_offset: 2 }, { rows: [['20261015', 'a', 5]], next_offset: null }];
  let n = 0;
  const { ctx, calls, props } = loadConnector({ responses: (url) => {
    if (url.includes('/looker/schema')) return { status: 200, body: { schema } };
    if (url.includes('/looker/data')) return { status: 200, body: { schema, ...pages[n++] } };
    return { status: 200, body: {} };
  } });
  props['rankhub.key'] = 'rh_good';
  const cfg = { dataset: 'rankings', project: '12' };
  const s = ctx.getSchema({ configParams: cfg });
  assert.deepEqual(s.schema.map((f) => f.id), schema.map((f) => f.name));
  assert.equal(s.schema.find((f) => f.id === 'date').type, 'YEAR_MONTH_DAY');
  assert.equal(s.schema.find((f) => f.id === 'position').type, 'NUMBER');
  const d = ctx.getData({ configParams: cfg, fields: [{ name: 'date' }, { name: 'keyword' }, { name: 'position' }], dateRange: { startDate: '2026-10-01', endDate: '2026-10-17' } });
  assert.deepEqual(d.schema.map((f) => f.id), ['date', 'keyword', 'position']);
  assert.equal(d.rows.length, 3);
  assert.deepEqual(d.rows[0].values, ['20261017', 'a', 3]);
  const dataCalls = calls.filter((c) => c.url.includes('/looker/data'));
  assert.equal(dataCalls.length, 2);
  assert.match(dataCalls[0].url, /start=2026-10-01&end=2026-10-17/);
  assert.match(dataCalls[1].url, /offset=2/);
  assert.ok(dataCalls.every((c) => c.opts.headers.Authorization === 'Bearer rh_good'));
  // config errors and a rejected key surface as user-facing errors, not a stack trace
  assert.throws(() => ctx.getSchema({ configParams: { dataset: 'rankings' } }), /Choose a project/);
  assert.throws(() => ctx.getSchema({ configParams: { dataset: 'x', project: '1' } }), /Choose a dataset/);
});

test('Code.gs shows a clear message when RankHub rejects the key', () => {
  const { ctx, props } = loadConnector({ responses: () => ({ status: 401, body: { error: 'unauthorized' } }) });
  props['rankhub.key'] = 'rh_old';
  assert.throws(() => ctx.getSchema({ configParams: { dataset: 'rankings', project: '1' } }), /rejected the API key/);
});

test('the manifest only allows the RankHub API host and declares the Looker Studio block', () => {
  const m = JSON.parse(fs.readFileSync(new URL('../integrations/looker-studio/appsscript.json', import.meta.url), 'utf8'));
  assert.deepEqual(m.urlFetchWhitelist, ['https://ops.example.com/api/v1/']);
  assert.equal(m.runtimeVersion, 'V8');
  assert.ok(m.dataStudio.name && m.dataStudio.company);
});
