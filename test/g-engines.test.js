// Phase G lane D: Site Audit / Position Tracking / Sensor tabs, On-Page idea categories, and the P2 depth
// (Map Rank 5x5 + keyword tabs, Reviews filters, content editor save, Optimizer top-3 pages, Advertising
// and PLA tabs, Reports templates). Handlers are called directly with a fake DataForSEO client.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { startFixtureSite } from './engines.fixture.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { RULES, RULE_THEME, THEMES } = await import('../src/engines/rules.js');
const { TEMPLATES } = await import('../src/tools/reports.js');
const content = await import('../src/tools/content.js');
const local = await import('../src/tools/local.js');
const { tick } = await import('../src/jobs.js');

let app;
let site;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); site = await startFixtureSite(); });
after(async () => { await site.close(); await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}

function fakeDfs(responder) {
  const calls = [];
  return {
    calls,
    call: async (endpoint, task, opts = {}) => {
      calls.push({ endpoint, task, opts });
      const r = await responder(endpoint, task);
      if (r instanceof Error) throw r;
      return { result: r.result ?? [], cost: r.cost ?? 0.003, cached: false, fetchedAt: new Date(), task, raw: r.raw ?? { tasks: [{ id: 'task-1', result: r.result ?? [] }] }, noResults: !!r.noResults };
    },
    items: (res) => res?.result?.[0]?.items || [],
    isConfigured: () => true,
  };
}

function ctx({ workspace, project }, input = {}, query = {}, dfs = fakeDfs(() => ({ result: [] })), method = 'GET') {
  return { req: { query, method }, user: { id: 1, role: 'owner' }, workspace, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, keyword: '', url: '', competitors: [], location: project.location_code, device: 'desktop', date: '30d', prompt: '', tab: '', include: '', run: false, ...input }, dfs, log: { info() {}, error() {} } };
}

const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

// ---------- Site Audit ----------
test('every rule maps to exactly one known theme', () => {
  const keys = new Set(THEMES.map((t) => t.key));
  for (const r of RULES) assert.ok(keys.has(RULE_THEME[r.id]), `rule ${r.id} has no theme`);
  assert.equal(Object.keys(RULE_THEME).length, RULES.length, 'no stray theme entries');
});

async function seedCrawl(s, { score, issues, pages, created }) {
  const c = await q('INSERT INTO crawls (project_id, workspace_id, state, started_at, finished_at, pages_crawled, page_limit, health_score, summary) VALUES (?, ?, "done", ?, ?, ?, 100, ?, ?)', [s.project.id, s.workspace.id, created, created, pages.length, score, JSON.stringify({ counts: { error: issues.filter((i) => i[1] === 'error').length, warning: issues.filter((i) => i[1] === 'warning').length, notice: 0 }, avgTtfbMs: 400, okPages: pages.filter((p) => p.status === 200).length })]);
  for (const p of pages) await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status, ttfb_ms, bytes, content_type, title, word_count, h1_count, depth) VALUES (?, ?, ?, ?, ?, 1000, ?, ?, 300, 1, ?)', [c.insertId, p.url, p.url, p.status, p.ttfb, p.type || 'text/html; charset=utf-8', p.title || 'A title long enough', p.depth || 0]);
  for (const [rule, sev, url] of issues) await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url, detail) VALUES (?, ?, ?, ?, NULL)', [c.insertId, rule, sev, url]);
  return c.insertId;
}

test('site audit tabs: verdict thresholds, issues filter, pages, statistics buckets, compare, thematic', async () => {
  const s = await seed();
  const h = 'https://acmeroofing.example';
  const first = await seedCrawl(s, { score: 65, created: new Date(Date.now() - 86400000), pages: [{ url: `${h}/`, status: 200, ttfb: 150 }, { url: `${h}/a`, status: 404, ttfb: 300, depth: 1 }], issues: [['http_error', 'error', `${h}/a`], ['title_short', 'notice', `${h}/`], ['thin_content', 'warning', `${h}/`]] });
  const second = await seedCrawl(s, { score: 92, created: new Date(), pages: [{ url: `${h}/`, status: 200, ttfb: 150 }, { url: `${h}/b`, status: 200, ttfb: 700, depth: 1 }, { url: `${h}/c`, status: 301, ttfb: 1800, depth: 2, type: 'text/html' }, { url: `${h}/d`, status: 200, ttfb: 1200, depth: 2, type: 'application/pdf' }], issues: [['thin_content', 'warning', `${h}/`], ['orphan_page', 'warning', `${h}/b`]] });
  assert.ok(second > first);
  const get = (input) => getTool('seo/site-audit').handler(ctx(s, input, {}, undefined));

  const ov = await get({});
  assert.equal(ov.state, 'ok');
  assert.deepEqual(ov.tabs.map((t) => t.key), ['overview', 'issues', 'pages', 'statistics', 'compare', 'thematic', 'checklist', 'links' /* r11 BQ-35 */, 'ai', 'budget', 'progress', 'js', 'vitals']);
  assert.equal(ov.verdict.tone, 'good', '92 is good');
  assert.match(ov.extra.diffLine, /Health 92 vs 65/);
  assert.match(ov.extra.diffLine, /\+27/);
  for (const [score, tone] of [[90, 'good'], [89.9, 'warn'], [70, 'warn'], [69.9, 'bad']]) {
    await q('UPDATE crawls SET health_score = ? WHERE id = ?', [score, second]);
    assert.equal((await get({})).verdict.tone, tone, `${score} -> ${tone}`);
  }

  const iss = await get({ tab: 'issues' });
  assert.equal(iss.tables[0].rows.length, 2);
  assert.equal(iss.tables[0].rows[0].theme, 'Internal linking', 'warnings sort by rule id: orphan_page first');
  assert.equal(iss.tables[0].rows[1].theme, 'Internal SEO');
  const filtered = await get({ tab: 'issues', include: 'orphan_page' });
  assert.equal(filtered.tables[0].rows.length, 1);
  assert.equal(filtered.tables[0].rows[0].rule, 'Orphan page (no internal links to it)');

  const pg = await get({ tab: 'pages' });
  assert.equal(pg.tables[0].rows.length, 4);

  const st = await get({ tab: 'statistics' });
  const statusRows = Object.fromEntries(st.tables[0].rows.map((r) => [r.bucket, r.pages]));
  assert.deepEqual(statusRows, { '2xx': 3, '3xx': 1 });
  const typeRows = Object.fromEntries(st.tables[1].rows.map((r) => [r.bucket, r.pages]));
  assert.equal(typeRows['text/html'], 3);
  assert.equal(typeRows['application/pdf'], 1);
  assert.deepEqual(st.tables[2].rows.map((r) => r.pages), [1, 1, 2]);
  assert.deepEqual(st.tables[3].rows.map((r) => r.pages), [1, 0, 1, 1, 1], 'ttfb buckets: 150 / none / 700 / 1200 / 1800');
  assert.equal(st.charts.length, 4);

  const cmp = await get({ tab: 'compare' });
  assert.equal(cmp.kpis[2].value, 1, 'orphan_page is new');
  assert.equal(cmp.kpis[3].value, 3 - 1, 'http_error and title_short fixed');
  assert.equal(cmp.tables[0].rows[0].url, `${h}/b`);

  const th = await get({ tab: 'thematic' });
  const themeRows = Object.fromEntries(th.tables[0].rows.map((r) => [r.theme, r]));
  assert.equal(themeRows['Internal SEO'].failing, 1);
  assert.equal(themeRows['Internal linking'].failing, 1);
  assert.equal(themeRows.HTTPS.failing, 0);
  assert.equal(th.tables.at(-1).rows.length, RULES.length);
  assert.ok(th.kpis.every((k) => typeof k.value === 'number'), 'every theme has a numeric score');

  // one finished crawl only -> compare is honest
  await q('DELETE FROM crawl_issues WHERE crawl_id = ?', [first]); await q('DELETE FROM crawls WHERE id = ?', [first]);
  const one1 = await get({ tab: 'compare' });
  assert.equal(one1.state, 'empty');
});

// ---------- Position Tracking ----------
async function seedRanks(s) {
  const mk = async (keyword, loc, dev, tags, vol) => (await q('INSERT INTO keywords (project_id, keyword, location_code, device, tags, volume) VALUES (?, ?, ?, ?, ?, ?)', [s.project.id, keyword, loc, dev, tags, vol])).insertId;
  const k1 = await mk('roof repair richmond ky', 1017874, 'desktop', 'service, brand', 500);
  const k2 = await mk('roof repair richmond ky', 1017874, 'mobile', 'service', 500);
  const k3 = await mk('metal roof lexington', 1017818, 'desktop', '', 200);
  const top = (domains) => JSON.stringify(domains.map((d, i) => ({ rank: i + 1, domain: d, url: `https://${d}/` })));
  const run = async (kid, kw, loc, dev, d, pos, url, features, doms) => q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url, serp_features, top10, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.002)', [s.project.id, d, kid, kw, loc, dev, pos, url, JSON.stringify(features), top(doms)]);
  await run(k1, 'roof repair richmond ky', 1017874, 'desktop', day(1), 12, 'https://acmeroofing.example/a', {}, ['rival.example', 'acmeroofing.example']);
  await run(k1, 'roof repair richmond ky', 1017874, 'desktop', day(0), 4, 'https://www.acmeroofing.example/b', { ai_overview: true, featured: true, featured_snippet: true }, ['rival.example', 'other.example', 'x.example', 'acmeroofing.example']);
  await run(k2, 'roof repair richmond ky', 1017874, 'mobile', day(0), 3, 'https://acmeroofing.example/b', { local_pack: true }, ['rival.example', 'a.example', 'acmeroofing.example']);
  await run(k3, 'metal roof lexington', 1017818, 'desktop', day(1), 30, 'https://acmeroofing.example/metal', {}, ['rival.example']);
  await run(k3, 'metal roof lexington', 1017818, 'desktop', day(0), null, null, {}, ['rival.example', 'third.example']);
  return { k1, k2, k3 };
}

test('position tracking tabs: rankings, competitors, pages, cannibalization, devices-locations, featured snippets, tags, verdict', async () => {
  const s = await seed();
  await seedRanks(s);
  const get = (input) => getTool('seo/position-tracking').handler(ctx(s, input));
  const ov = await get({});
  assert.equal(ov.state, 'ok');
  assert.deepEqual(ov.tabs.map((t) => t.key), ['overview', 'rankings', 'competitors', 'pages', 'cannibalization', 'devices-locations', 'featured-snippets', 'tags', 'ai', 'ownership', 'clusters', 'engines', 'settings', 'paid', 'share-of-voice']);
  assert.equal(ov.charts.length, 3);
  assert.ok(ov.verdict.label);

  const rk = await get({ tab: 'rankings' });
  assert.equal(rk.charts[0].id, 'buckets');
  assert.equal(rk.tables[0].rows.length, 3);

  const cp = await get({ tab: 'competitors' });
  assert.equal(cp.tables[0].rows[0].domain, 'rival.example');
  assert.equal(cp.charts[0].labels[0], 'rival.example');

  const pg = await get({ tab: 'pages' });
  assert.equal(pg.tables[0].rows.length, 1, 'both ranking runs use the /b page (www and bare host are one)');
  assert.equal(pg.tables[0].rows[0].keywords, 2);
  assert.equal(pg.tables[0].rows[0].avgPosition, 3.5);
  assert.equal(pg.tables[0].rows[0].best, 3);

  const cn = await get({ tab: 'cannibalization' });
  assert.equal(cn.tables[0].rows.length, 1, 'two URLs ranked for the desktop keyword');

  const dl = await get({ tab: 'devices-locations' });
  const cols = dl.tables[0].columns.map((c) => c.label);
  assert.equal(cols.length, 1 + 3, 'keyword + 3 location/device combos');
  assert.ok(cols.some((c) => /mobile/.test(c)));
  const r1 = dl.tables[0].rows.find((r) => r.keyword === 'roof repair richmond ky');
  assert.ok(Object.values(r1).includes(4) && Object.values(r1).includes(3));

  const fs = await get({ tab: 'featured-snippets' });
  assert.equal(fs.tables[0].rows.length, 2, 'ai/snippet keyword and local pack keyword');
  assert.equal(fs.kpis[1].value, 1, 'we own one snippet');
  assert.equal(fs.tables[0].rows.find((r) => r.device === 'desktop').snippet, 'ours');

  const tg = await get({ tab: 'tags' });
  const byTag = Object.fromEntries(tg.tables[0].rows.map((r) => [r.tag, r]));
  assert.equal(byTag.service.keywords, 2);
  assert.equal(byTag.brand.keywords, 1);
  assert.equal(byTag['(untagged)'].keywords, 1);
  assert.equal(byTag.service.top10, 2);
});

// ---------- Sensor ----------
test('sensor tabs: deviations (5+ places) and winners & losers work from 2 days; overview needs 7', async () => {
  const s = await seed();
  await seedRanks(s);
  const get = (input) => getTool('seo/sensor').handler(ctx(s, input));
  const ov = await get({});
  assert.equal(ov.state, 'collecting');
  assert.match(ov.message, /2 day\(s\) of rank runs/);
  assert.equal(ov.tabs.length, 5); // overview, personal score (10/02), deviations, winners & losers, SERP features (G49)
  const dv = await get({ tab: 'deviations' });
  assert.equal(dv.state, 'ok');
  const rows = Object.fromEntries(dv.tables[0].rows.map((r) => [r.keyword + r.device, r]));
  assert.equal(rows['roof repair richmond kydesktop'].moved, 8, '12 -> 4');
  assert.equal(rows['roof repair richmond kydesktop'].direction, 'up');
  assert.equal(rows['metal roof lexingtondesktop'].moved, -71, '30 -> not ranked (101)');
  assert.equal(rows['metal roof lexingtondesktop'].direction, 'down');
  assert.equal(dv.kpis[0].value, 2);

  const wl = await get({ tab: 'winners-losers' });
  assert.equal(wl.state, 'ok');
  const winners = wl.tables[0].rows.map((r) => r.domain);
  assert.ok(winners.includes('other.example') && winners.includes('x.example') && winners.includes('third.example'));
  const ourRow = [...wl.tables[0].rows, ...wl.tables[1].rows].find((r) => r.domain === 'acmeroofing.example');
  assert.equal(ourRow.change, 1, 'our domain is in the top 10 of 1 SERP on day 1 and 2 on the last day');
  assert.equal(ourRow.ours, 'this project');
  // 7 days of history unlocks the overview line
  const k = (await one('SELECT id FROM keywords LIMIT 1')).id;
  for (let d = 2; d <= 8; d++) await q('INSERT IGNORE INTO rank_runs (project_id, run_date, keyword_id, keyword, position, top10) VALUES (?, ?, ?, "roof repair richmond ky", 5, ?)', [s.project.id, day(d), k, JSON.stringify([{ rank: 1, domain: 'rival.example' }])]);
  const ov7 = await get({});
  assert.equal(ov7.state, 'ok');
  assert.equal(ov7.charts[0].id, 'vol');
});

// ---------- On-Page Checker ----------
test('on-page checker groups ideas into the seven categories, each idea with evidence', async () => {
  const s = await seed();
  const serp = { result: [{ item_types: ['organic', 'people_also_ask', 'local_pack', 'ai_overview'], items: ['/about', '/services', '/thin', '/noalt'].map((p, i) => ({ type: 'organic', rank_group: i + 1, rank_absolute: i + 1, domain: '127.0.0.1', title: 't', url: `${site.base}${p}` })) }] };
  const dfs = fakeDfs(() => serp);
  const { onPageDeps } = await import('../src/tools/seo-engines.js');
  onPageDeps.fetchImpl = globalThis.fetch; // the fixture site is on 127.0.0.1, which the SSRF guard rightly refuses
  let vm;
  try { vm = await getTool('seo/on-page-checker').handler(ctx(s, { run: true, url: `${site.base}/noalt`, keyword: 'zzz unlikely phrase' }, {}, dfs)); } finally { onPageDeps.fetchImpl = null; }
  assert.equal(vm.state, 'ok');
  const cats = new Set(vm.extra.ideas.map((i) => i.category));
  for (const c of ['strategy', 'serp-features', 'semantic', 'backlinks', 'ux']) assert.ok(cats.has(c), `missing ${c}: ${[...cats]}`);
  for (const i of vm.extra.ideas) { assert.ok(i.text && i.evidence, JSON.stringify(i)); assert.ok(['strategy', 'serp-features', 'content', 'semantic', 'backlinks', 'technical', 'ux'].includes(i.category)); }
  assert.deepEqual(vm.tables.slice(0, 7).map((t) => t.title.split(' ')[0]), ['Strategy', 'SERP', 'Content', 'Semantic', 'Backlinks', 'Technical', 'UX']);
  assert.ok(vm.extra.ideas.some((i) => i.category === 'ux' && /alt text/.test(i.text)), 'the /noalt fixture page has images without alt');
});

// ---------- P2 depth: Local ----------
test('map-rank: 5x5 is the default and is priced first; keyword tabs open the stored run', async () => {
  const s = await seed();
  const dfs = fakeDfs(() => ({ result: [{ items: [{ type: 'maps_search', rank_group: 2, title: 'Acme Roofing', domain: 'acmeroofing.example' }] }], cost: 0.002 }));
  const priced = await getTool('local/map-rank').handler(ctx(s, { run: true, keyword: 'roof repair' }, {}, dfs));
  assert.equal(dfs.calls.length, 0);
  assert.equal(priced.extra.n, 5);
  assert.match(priced.message, /25 Maps calls/);
  assert.equal(priced.extra.estimate, 0.075);
  const three = await getTool('local/map-rank').handler(ctx(s, { run: true, keyword: 'roof repair' }, { grid: '3' }, dfs));
  assert.match(three.message, /9 Maps calls/);
  // BUG-008: each Run queues a job; the worker tick makes the calls.
  const { mapRankRunDeps } = await import('../src/jobs/map_rank_run.js');
  mapRankRunDeps.client = () => dfs;
  await getTool('local/map-rank').handler(ctx(s, { run: true, keyword: 'roof repair' }, { action: 'run', grid: '3' }, dfs));
  await getTool('local/map-rank').handler(ctx(s, { run: true, keyword: 'metal roof' }, { action: 'run', grid: '3' }, dfs));
  assert.equal(dfs.calls.length, 0, 'Run only queues');
  await tick({ budgetMs: 15000 });
  assert.equal(dfs.calls.length, 18);
  const home = await getTool('local/map-rank').handler(ctx(s, {}, {}, dfs));
  assert.deepEqual(home.tabs.map((t) => t.key).filter((k) => !['by-tag', 'schedule-share', 'grids'].includes(k)).sort(), ['metal roof', 'roof repair']); // + Tags and Schedule & share tabs (G104), City grids (lane 9)
  assert.equal(home.tables[0].rows.length, 2, 'history table');
  const tab = await getTool('local/map-rank').handler(ctx(s, { tab: 'metal roof' }, {}, dfs));
  assert.equal(tab.state, 'ok');
  assert.equal(tab.extra.grid.keyword, 'metal roof');
  assert.equal(dfs.calls.length, 18, 'opening a tab spends nothing');
});

test('reviews: filter tabs by rating and replied', async () => {
  const s = await seed();
  const rv = (id, rating, answer, replied) => q('INSERT INTO reviews (project_id, review_id, author, rating, text, owner_answer, replied) VALUES (?, ?, ?, ?, "t", ?, ?)', [s.project.id, id, `A${id}`, rating, answer, replied]);
  await rv('1', 5, 'thanks', 0); await rv('2', 5, null, 0); await rv('3', 4, null, 1); await rv('4', 3, null, 0); await rv('5', 1, null, 0);
  const get = (tab) => getTool('local/reviews').handler(ctx(s, { tab }, {}));
  const all = await get('');
  assert.deepEqual(all.tabs.filter((t) => t.key !== 'competitors').map((t) => `${t.key}:${t.count}`), ['all:5', 'needs-reply:3', 'replied:2', '5-star:2', '4-star:1', '3-star:1', 'low:1']);
  assert.equal(all.kpis[0].value, 5);
  const needs = await get('needs-reply');
  assert.equal(needs.tables[0].rows.length, 3);
  assert.equal(needs.kpis[0].value, 5, 'KPIs stay on the full set');
  assert.equal((await get('replied')).tables[0].rows.length, 2);
  assert.equal((await get('5-star')).extra.reviews.length, 2);
  assert.equal((await get('low')).tables[0].rows[0].author, 'A5');
});

// ---------- P2 depth: Content ----------
test('my-content: a POST with action=save updates the body in place; a GET never writes', async () => {
  const s = await seed();
  const d = await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body) VALUES (?, ?, "draft", "Draft", "old body text")', [s.workspace.id, s.project.id]);
  const get = await getTool('content/my-content').handler(ctx(s, {}, { action: 'save', doc_id: String(d.insertId), body: 'hijack' }));
  assert.equal((await one('SELECT body FROM content_docs WHERE id = ?', [d.insertId])).body, 'old body text', 'GET does not write');
  assert.ok(!get.flash);
  const vm = await getTool('content/my-content').handler(ctx(s, {}, { action: 'save', doc_id: String(d.insertId), body: 'new body with five words' }, undefined, 'POST'));
  assert.equal((await one('SELECT body FROM content_docs WHERE id = ?', [d.insertId])).body, 'new body with five words');
  assert.match(vm.flash, /Saved doc #\d+ \(5 words\)/);
  assert.equal(vm.extra.doc.body, 'new body with five words');
  assert.equal(vm.extra.editable, true);
  const other = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("O", "o", "free")');
  const foreign = await q('INSERT INTO content_docs (workspace_id, kind, title, body) VALUES (?, "draft", "x", "theirs")', [other.insertId]);
  const bad = await getTool('content/my-content').handler(ctx(s, {}, { action: 'save', doc_id: String(foreign.insertId), body: 'mine now' }, undefined, 'POST'));
  assert.match(bad.flash, /not found/);
  assert.equal((await one('SELECT body FROM content_docs WHERE id = ?', [foreign.insertId])).body, 'theirs');
});

test('optimizer: terms come from the top-3 competitor pages and the table says so; falls back to snippets when they cannot be fetched', async () => {
  const s = await seed();
  const html = (w) => `<html><head><title>Roof</title></head><body><h1>Roof</h1><p>${w}</p></body></html>`;
  const pages = { 'https://a.com/1': html('flashing membrane leak flashing membrane'), 'https://b.com/2': html('flashing membrane warranty leak'), 'https://c.com/3': html('gutter warranty') };
  const serp = { result: [{ items: [1, 2, 3].map((n, i) => ({ type: 'organic', rank_group: n, domain: ['a', 'b', 'c'][i] + '.com', url: `https://${['a', 'b', 'c'][i]}.com/${n}`, title: `Roof repair ${n}`, description: 'repair roof leak' })) }], cost: 0.0027 };
  const before = content.deps.fetchPage;
  try {
    content.deps.fetchPage = async (url) => { if (pages[url]) return { html: pages[url], finalUrl: url, bytes: 100 }; return { html: html('flashing leak'), finalUrl: url, bytes: 100 }; };
    const vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeroofing.example/x', keyword: 'roof repair' }, {}, fakeDfs(() => serp)));
    const terms = vm.tables.find((t) => t.title.startsWith('Recommended terms'));
    assert.match(terms.title, /top-3 competitor pages/);
    assert.ok(terms.rows.some((r) => r.term === 'flashing' && r.docs >= 2));
    assert.ok(terms.rows.some((r) => r.term === 'warranty'), 'a term in 2 of the 3 fetched pages');
    assert.equal(vm.tables.find((t) => t.title === 'Competitor pages fetched').rows.length, 3);
    content.deps.fetchPage = async (url) => { if (url.includes('Acme Roofing')) return { html: html('x'), finalUrl: url, bytes: 1 }; throw new Error('blocked'); };
    const fb = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeroofing.example/x', keyword: 'roof repair' }, {}, fakeDfs(() => serp)));
    assert.match(fb.tables.find((t) => t.title.startsWith('Recommended terms')).title, /SERP snippets/);
    assert.match(fb.tables.find((t) => t.title === 'Competitor pages fetched').rows[0].status, /failed: blocked/);
  } finally { content.deps.fetchPage = before; }
});

// ---------- P2 depth: Ads ----------
test('advertising research: tabs read the stored run at $0; changes compares two runs; competitors and ad copies from the SERP', async () => {
  const s = await seed();
  let round = 1;
  const dfs = fakeDfs((endpoint) => {
    if (endpoint.startsWith('dataforseo_labs')) {
      const kws = round === 1 ? [['kw a', 1], ['kw b', 2], ['kw c', 3]] : [['kw a', 2], ['kw b', 2], ['kw d', 1]];
      return { result: [{ items: kws.map(([k, p]) => ({ keyword_data: { keyword: k, keyword_info: { search_volume: 100, cpc: 2 } }, ranked_serp_element: { serp_item: { rank_group: p, title: 'Ad', url: 'https://acmeroofing.example' } } })) }], cost: 0.02 };
    }
    return { result: [{ items: [{ type: 'paid', rank_group: 1, domain: 'rival.com', title: 'Rival', description: 'Free quotes', url: 'https://rival.com' }, { type: 'paid', rank_group: 2, domain: 'www.acmeroofing.example', title: 'Us', description: 'Same week', url: 'https://acmeroofing.example' }] }], cost: 0.002 };
  });
  const get = (input, query = {}) => getTool('ads/advertising-research').handler(ctx(s, { run: true, ...input }, query, dfs));
  const priced = await get({});
  assert.equal(priced.state, 'empty');
  assert.equal(dfs.calls.length, 0, 'priced first, nothing spent');
  const r1 = await get({}, { action: 'run', serps: '2' });
  assert.equal(dfs.calls.length, 3);
  assert.deepEqual(r1.tabs.map((t) => t.key), ['positions', 'changes', 'competitors', 'ads-copies', 'pages', 'subdomains', 'history', 'keyword-history']);
  const first = await get({ tab: 'changes' });
  assert.match(first.message, /first for/);
  assert.equal(dfs.calls.length, 3, 'stored run read at $0');
  round = 2;
  await get({}, { action: 'run', serps: '2' });
  assert.equal(dfs.calls.length, 6);
  const ch = await get({ tab: 'changes' });
  const rows = Object.fromEntries(ch.tables[0].rows.map((r) => [r.keyword, r]));
  assert.equal(rows['kw a'].change, 'moved');
  assert.equal(rows['kw a'].moved, -1, 'position 1 -> 2 is one place lost');
  assert.equal(rows['kw c'].change, 'lost');
  assert.equal(rows['kw d'].change, 'new');
  assert.equal(rows['kw b'], undefined, 'unchanged keywords are not listed');
  const comp = await get({ tab: 'competitors' });
  assert.equal(comp.tables[0].rows[0].domain, 'rival.com');
  assert.equal(comp.tables[0].rows.find((r) => r.domain === 'www.acmeroofing.example').target, 'yes');
  const copies = await get({ tab: 'ads-copies' });
  assert.equal(copies.tables[0].rows.length, 4);
  assert.equal(dfs.calls.length, 6);
  // snapshots never show up as documents
  const docs = await getTool('content/my-content').handler(ctx(s, {}, {}));
  assert.equal(docs.tables[0].rows.length, 0);
});

test('pla research: positions and competitors (seller) tabs', async () => {
  const s = await seed();
  const dfs = fakeDfs(() => ({ result: [], cost: 0.0015, raw: { tasks: [{ id: 'm-1' }] } }));
  await getTool('ads/pla-research').handler(ctx(s, { run: true, keyword: 'roof sealant' }, { action: 'fetch' }, dfs));
  const job = await one('SELECT * FROM jobs WHERE type = "dfs_task"');
  local.deps.fetch = async () => ({ json: async () => ({ tasks: [{ status_code: 20000, result: [{ items: [
    { type: 'google_shopping_serp', rank_absolute: 1, seller: 'Home Depot', title: 'A', price: 20 },
    { type: 'google_shopping_serp', rank_absolute: 2, seller: 'Home Depot', title: 'B', price: 30 },
    { type: 'google_shopping_paid', rank_absolute: 3, seller: 'Lowes', title: 'C', price: 10 },
  ] }] }] }) });
  await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [job.id]);
  await tick({ budgetMs: 5000 });
  const pos = await getTool('ads/pla-research').handler(ctx(s, { run: true, keyword: 'roof sealant' }, {}, dfs));
  assert.deepEqual(pos.tabs.map((t) => t.key), ['positions', 'competitors', 'copies', 'history', 'observed-keywords']);
  assert.equal(pos.tables[0].rows.length, 3);
  const comp = await getTool('ads/pla-research').handler(ctx(s, { run: true, keyword: 'roof sealant', tab: 'competitors' }, {}, dfs));
  assert.equal(comp.tables[0].rows[0].seller, 'Home Depot');
  assert.equal(comp.tables[0].rows[0].avgPrice, 25);
  assert.equal(comp.tables[0].rows[1].paid, 1);
});

// ---------- P2 depth: Reports ----------
test('report templates: Monthly SEO widgets, and the GA4 / GSC templates say they need consent', async () => {
  const s = await seed();
  const monthly = TEMPLATES.find((t) => t.key === 'monthly-seo');
  assert.deepEqual(monthly.widgets, ['seo/domain-overview', 'seo/organic-rankings', 'seo/top-pages', 'seo/backlinks', 'seo/site-audit', 'seo/position-tracking']);
  assert.ok(TEMPLATES.find((t) => t.key === 'ga4') && TEMPLATES.find((t) => t.key === 'gsc'));
  const vm = await getTool('reports/templates').handler(ctx(s));
  const by = Object.fromEntries(vm.tables[0].rows.map((r) => [r.name, r.ready]));
  assert.equal(by['Monthly SEO'], 'ready');
  assert.equal(by['GA4 traffic'], 'needs consent');
  assert.equal(by['Search Console'], 'needs consent');
  assert.equal(vm.kpis[2].value, 'needs consent');
});
