// UX reskin step 2 (docs/ux/UX-DESIGN-GUIDE.md section 4): the shared table partial. Sticky filter bar
// (text + chips for the main number columns, intent, Advanced filters), "Title: count", black table action,
// Manage columns (n/m), Export, expand chevron + checkbox rows, I/T/C/N intent badges, KD dot, compact numbers.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;

const ok = await dbAvailable();
const { buildApp, fmt } = await import('../src/app.js');
const { getTool, registerTool } = await import('../src/tools/registry.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'tbl@example.com', password: 'longenough123', name: 'T', workspace: 'Tbl Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  return { cookie };
}
async function withHandler(key, handler, fn) {
  const real = getTool(key);
  registerTool(key, handler, real?.meta);
  try { return await fn(); } finally { if (real) registerTool(key, real.handler, real.meta); }
}

const kwTable = (extra = {}) => ({
  title: 'Organic Search Positions',
  columns: [
    { key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'intent', label: 'Intent', kind: 'chip' }, { key: 'position', label: 'Pos', align: 'right' },
    { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' },
    { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'url', label: 'URL' }, { key: 'note', label: 'Note', hidden: true },
  ],
  rows: [
    { keyword: 'roof repair', kwHref: '/seo/keyword-overview?keyword=roof+repair', intent: 'commercial', position: 3, volume: 33120, kd: 12, cpc: 9.5, traffic: 1290, url: '/roof-repair/', note: 'n1' },
    { keyword: 'what is a roof', kwHref: '/seo/keyword-overview?keyword=what+is+a+roof', intent: ['informational', 'transactional'], position: 40, volume: 880, kd: 74, cpc: 0.2, traffic: 4, url: '/blog/', note: 'n2' },
    { keyword: '<b>odd</b>', kwHref: '/x', intent: 'weird', position: null, volume: null, kd: 'n/a', cpc: null, traffic: null, url: null, note: null },
  ],
  selectable: 'keyword',
  ...extra,
});

test('table: filter bar, header, actions, row furniture, badges, KD dots, compact numbers', async () => {
  const { cookie } = await signup();
  await withHandler('seo/organic-rankings', async () => ({ state: 'ok', tables: [kwTable()] }), async () => {
    const res = await app.inject({ method: 'GET', url: '/seo/organic-rankings', headers: { cookie } });
    assert.equal(res.statusCode, 200);
    const b = res.body;
    // Sticky filter bar: text filter by keyword, chips for Pos / Volume / KD, intent chip, Advanced filters for the rest.
    assert.match(b, /<div class="table-filters" data-table-filters>/);
    assert.match(b, /placeholder="Filter by keyword" data-filter/);
    assert.match(b, /data-range-filter="2">\s*<summary>Pos /);
    assert.match(b, /data-range-filter="3">\s*<summary>Volume /);
    assert.match(b, /data-range-filter="4">\s*<summary>KD /);
    assert.match(b, /data-intent-filter="1"/);
    assert.match(b, /<summary>Advanced filters /);
    assert.match(b, /<div class="adv-row" data-range-filter="5"><span>CPC<\/span>/);
    assert.match(b, /<div class="adv-row" data-range-filter="6"><span>Traffic<\/span>/);
    // Header: "Title: count", black table action, Manage columns (visible/total), Export (CSV link).
    assert.match(b, /<h3>Organic Search Positions: <span class="count mono">3<\/span>/);
    assert.match(b, /<button type="button" class="btn-action" data-bulk-primary>\+ Add to keyword list<\/button>/);
    assert.match(b, /Manage columns <span class="col-count" data-col-count>\(8\/9\)<\/span>/);
    assert.match(b, /href="\/seo\/organic-rankings\?[^"]*format=csv[^"]*table=0"[^>]*>[\s\S]*?Export<\/a>/);
    // Rows: expand chevron + checkbox in the first column.
    assert.equal((b.match(/data-expand aria-expanded="false"/g) || []).length, 3);
    assert.match(b, /<input type="checkbox" data-select value="roof repair" aria-label="Select row">/);
    // Intent badges (unknown values fall back to a plain chip), KD dot bands, compact numbers with exact title.
    assert.match(b, /data-intent="C"><span class="intents"><span class="intent intent-c" title="Commercial">C<\/span><\/span>/);
    assert.match(b, /data-intent="IT"><span class="intents"><span class="intent intent-i" title="Informational">I<\/span><span class="intent intent-t" title="Transactional">T<\/span>/);
    assert.match(b, /<span class="chip chip-muted">weird<\/span>/);
    assert.match(b, /<span class="kd">12<span class="kd-dot kd-vlow" title="Very easy"><\/span><\/span>/);
    assert.match(b, /<span class="kd">74<span class="kd-dot kd-vhigh" title="Very hard"><\/span><\/span>/);
    assert.match(b, /data-v="33120"><span title="33,120">33.1K<\/span>/);
    assert.match(b, /data-v="1290"><span title="1,290">1.3K<\/span>/);
    assert.match(b, /data-v="880">880</);
    // Escaping is unchanged: a row value is text, never markup.
    assert.ok(!b.includes('<b>odd</b>'));
    assert.ok(b.includes('&lt;b&gt;odd&lt;/b&gt;'));
    // URL cells keep their open link (now an icon) and Brief.
    assert.match(b, /href="https:\/\/acmeroofing.example\/roof-repair\/" target="_blank" rel="noopener nofollow" title="Open the page in a new tab" aria-label="Open the page in a new tab" class="ext"><svg/);

    // CSV keeps exact numbers and has none of the screen furniture.
    const csv = await app.inject({ method: 'GET', url: '/seo/organic-rankings?format=csv&table=0', headers: { cookie } });
    assert.equal(csv.statusCode, 200);
    assert.match(csv.body, /33120/);
    assert.doesNotMatch(csv.body, /33\.1K|intent-c|kd-dot/);
    // Print view: numbers exact, no filter bar, no chevrons or checkboxes.
    const pr = await app.inject({ method: 'GET', url: '/seo/organic-rankings?format=print', headers: { cookie } });
    assert.equal(pr.statusCode, 200);
    assert.doesNotMatch(pr.body, /data-table-filters|data-expand|data-select|btn-action/);
    assert.match(pr.body, /33,120/);
  });
});

test('table: a non-selectable table gets no checkbox, an optional primary action, and no filter bar for one row', async () => {
  const { cookie } = await signup();
  const t = { title: 'Pages', columns: [{ key: 'page', label: 'Page' }, { key: 'n', label: 'Clicks', align: 'right', kind: 'int' }], rows: [{ page: '/a', n: 5 }], primary: { label: '+ Add page', href: '/seo/site-audit' } };
  await withHandler('seo/top-pages', async () => ({ state: 'ok', tables: [t] }), async () => {
    const b = (await app.inject({ method: 'GET', url: '/seo/top-pages', headers: { cookie } })).body;
    assert.doesNotMatch(b, /data-select[ =]/);
    assert.doesNotMatch(b, /data-table-filters/);
    assert.match(b, /<a class="btn-action" href="\/seo\/site-audit">\+ Add page<\/a>/);
    assert.match(b, /data-expand/);
  });
});

test('table: an empty table spans every column, chevron column included', async () => {
  const { cookie } = await signup();
  const t = { title: 'Empty', columns: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }], rows: [], note: 'Nothing yet.' };
  await withHandler('seo/top-pages', async () => ({ state: 'ok', tables: [t] }), async () => {
    const b = (await app.inject({ method: 'GET', url: '/seo/top-pages', headers: { cookie } })).body;
    assert.match(b, /<td colspan="3" class="empty-row">Nothing yet\.<\/td>/);
  });
});

test('fmt compact', () => {
  assert.equal(fmt(999, 'compact'), '999');
  assert.equal(fmt(1000, 'compact'), '1K');
  assert.equal(fmt(1290, 'compact'), '1.3K');
  assert.equal(fmt(33120, 'compact'), '33.1K');
  assert.equal(fmt(250000, 'compact'), '250K');
  assert.equal(fmt(2_400_000, 'compact'), '2.4M');
  assert.equal(fmt(-15300, 'compact'), '-15.3K');
  assert.equal(fmt(null, 'compact'), '—');
});
