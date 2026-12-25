// r13-seo item 7 (API backlog #9): Subfolder and URL organic reports through Labs ranked_keywords with a relative_url
// filter. Run-gated: a GET reads the cache only (price shown, nothing bought); a POST Run buys exactly one Labs call
// carrying the filter. The Semrush aliases subfolder_organic / url_organic are served by it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { tenant, guardFetch, json, dfsEnvelope } = await import('./r13-seo.fixture.js');
const { normalizeFolder, splitUrl, scopedTask } = await import('../src/tools/r13-seo.js');
const { SEMRUSH_REPORTS, mapSemrushParams } = await import('../src/api/semrush-reports.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

const item = (kw, url, rank, etv, vol) => ({ se_type: 'google', keyword_data: { keyword: kw, keyword_info: { search_volume: vol, cpc: 4.5 }, keyword_properties: { keyword_difficulty: 22 } }, ranked_serp_element: { serp_item: { type: 'organic', rank_group: rank, rank_absolute: rank, url, relative_url: new URL(url).pathname, etv, rank_changes: { previous_rank_absolute: rank + 1, is_new: false, is_up: true, is_down: false } } } });
const LABS = dfsEnvelope([{ se_type: 'google', target: 'acmeroofing.example', location_code: 2840, language_code: 'en', total_count: 2, items_count: 2, items: [item('roof repair lexington ky', 'https://acmeroofing.example/roof-repair/lexington/', 2, 40.5, 320), item('emergency roof repair', 'https://acmeroofing.example/roof-repair/emergency/', 6, 8.1, 210)] }], 0.0201);

test('pure: folder and URL normalisation and the filtered task', () => {
  assert.equal(normalizeFolder('roof-repair'), '/roof-repair/');
  assert.equal(normalizeFolder('https://acmeroofing.example/roof-repair/x'), '/roof-repair/x/');
  assert.equal(normalizeFolder('acmeroofing.example/blog/'), '/blog/');
  assert.equal(normalizeFolder('/'), null, 'the root is the whole domain, not a folder');
  assert.equal(normalizeFolder('/a%/'), null, 'LIKE wildcards are refused');
  assert.deepEqual(splitUrl('https://www.acmeroofing.example/roof-repair/?x=1'), { domain: 'acmeroofing.example', path: '/roof-repair/' });
  assert.deepEqual(scopedTask('acmeroofing.example', 2840, { folder: '/roof-repair/' }).filters, ['ranked_serp_element.serp_item.relative_url', 'like', '/roof-repair/%']);
  assert.deepEqual(scopedTask('acmeroofing.example', 2840, { path: '/roof-repair/' }).filters, ['ranked_serp_element.serp_item.relative_url', '=', '/roof-repair/']);
});

test('GET is cache-only with the price; POST Run buys one filtered Labs call; Semrush aliases served', async () => {
  const t = await tenant(app, 'subfolder@example.com');
  const sent = [];
  const g = guardFetch((url, opts) => { if (/dataforseo\.com/.test(url)) { sent.push({ url, task: JSON.parse(opts.body)[0] }); return json(LABS); } return null; });
  try {
    const url = `/seo/organic-rankings?project=${t.projectId}&domain=acmeroofing.example&subfolder=/roof-repair/`;
    const open = JSON.parse((await t.b.get(`${url}&format=json&run=1`)).body);
    assert.equal(open.state, 'empty');
    assert.match(open.message, /Press Run/);
    assert.match(open.message, /about \$0\.02/, 'the owner sees the price before running');
    assert.equal(sent.length, 0, 'a GET never buys');
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n), 0);
    const html = await t.b.get(url);
    assert.equal(html.statusCode, 200);
    assert.match(html.body, /Subfolder or URL report/);
    const ran = await t.b.post(`${url}&format=json`, { run: '1' });
    const vm = JSON.parse(ran.body);
    assert.equal(sent.length, 1, 'exactly one Labs call');
    assert.match(sent[0].url, /dataforseo_labs\/google\/ranked_keywords\/live/);
    assert.deepEqual(sent[0].task.filters, ['ranked_serp_element.serp_item.relative_url', 'like', '/roof-repair/%']);
    assert.equal(vm.state, 'ok');
    assert.match(vm.tables[0].title, /^Organic positions in folder \(2\)/);
    assert.deepEqual(vm.tables[0].rows.map((r) => r.keyword), ['roof repair lexington ky', 'emergency roof repair']);
    // Reopening reads the cache for free.
    const again = JSON.parse((await t.b.get(`${url}&format=json`)).body);
    assert.equal(again.state, 'ok');
    assert.equal(sent.length, 1);
    // Without subfolder/scope the original Organic Rankings page answers (and never spends on GET).
    const plain = await t.b.get(`/seo/organic-rankings?project=${t.projectId}&domain=acmeroofing.example&format=json`);
    assert.doesNotMatch(plain.body, /Organic positions in folder/);
    assert.equal(sent.length, 1);

    // Semrush aliases
    const sf = SEMRUSH_REPORTS.find((r) => r.name === 'subfolder_organic');
    const uo = SEMRUSH_REPORTS.find((r) => r.name === 'url_organic');
    assert.equal(sf.status, 'available');
    assert.equal(uo.status, 'available');
    assert.deepEqual(mapSemrushParams(uo, { url: 'https://acmeroofing.example/roof-repair/', database: 'us' }), { url: 'https://acmeroofing.example/roof-repair/', location: 2840, scope: 'url', domain: 'acmeroofing.example' });
    const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run'] })).raw;
    const res = await app.inject({ method: 'POST', url: '/api/v1/catalog/subfolder_organic/execute', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, payload: JSON.stringify({ project: t.projectId, subfolder: 'acmeroofing.example/roof-repair/', database: 'us' }) });
    assert.equal(res.statusCode, 200, res.body);
    assert.match(res.body, /roof repair lexington ky/, 'served from the cache filled by the Run');
    assert.equal(sent.length, 1, 'without run=true the alias buys nothing');
    const urlRes = await app.inject({ method: 'POST', url: '/api/v1/catalog/url_organic/execute', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, payload: JSON.stringify({ project: t.projectId, url: 'https://acmeroofing.example/roof-repair/lexington/', run: true }) });
    assert.equal(urlRes.statusCode, 200, urlRes.body);
    assert.equal(sent.length, 2, 'url_organic with run=true buys one call');
    assert.deepEqual(sent[1].task.filters, ['ranked_serp_element.serp_item.relative_url', '=', '/roof-repair/lexington/']);
    assert.equal(sent[1].task.target, 'acmeroofing.example');
  } finally { g.restore(); }
  assert.ok(g.calls.every((c) => /dataforseo\.com/.test(c.url)));
});
