import { browserRequest } from './helpers.js';
// Quick tools lane: SERP snippet pixels, SERP checker (priced before Run, cache-only plain load), rank checker
// parsing, sitemap from crawl rows, GBP description gate with an injected completion, review link, page smoke.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { cacheKey } = await import('../src/data/dataforseo.js');
const px = await import('../src/engines/serp-pixels.js');
const qt = await import('../src/tools/quick-tools.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  // app.js does not register routes/gaps7.js yet (orchestrator adds the line); register it here if missing.
  if (!app.hasRoute({ method: 'GET', url: '/x/sitemap/:file' })) await app.register((await import('../src/routes/gaps7.js')).default);
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; });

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
      return { result: r.result ?? [], cost: r.cost ?? 0.003, cached: false, fetchedAt: new Date(), task, raw: { tasks: [{ id: 't', result: r.result ?? [] }] } };
    },
    items: (res) => res?.result?.[0]?.items || [],
    isConfigured: () => true,
  };
}

function ctx({ workspace, project }, input = {}, query = {}, dfs = fakeDfs(() => ({ result: [] }))) {
  return { req: { query, auth: { user: { ui_mode: 'advanced' } } }, user: { id: 1 }, workspace, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, keyword: '', url: '', competitors: [], location: project.location_code, device: 'desktop', date: '30d', prompt: '', run: false, ...input }, dfs, log: { info() {}, error() {} } };
}

const SERP = (kw) => ({
  keyword: kw, item_types: ['local_pack', 'organic', 'people_also_ask', 'ai_overview'],
  items: [
    { type: 'ai_overview', rank_absolute: 1 },
    { type: 'local_pack', rank_absolute: 2, title: 'Acme Roofing', domain: 'acmeroofing.example' },
    { type: 'organic', rank_group: 1, rank_absolute: 3, domain: 'www.rival.com', url: 'https://www.rival.com/', title: 'Rival Roofing' },
    { type: 'people_also_ask', rank_absolute: 4, items: [{}, {}] },
    { type: 'organic', rank_group: 2, rank_absolute: 5, domain: 'www.acmeroofing.example', url: 'https://www.acmeroofing.example/flat-roof/', title: 'Flat roofs' },
  ],
});

async function putCache(endpoint, task, result) {
  const key = cacheKey(endpoint + (config.dataforseo.sandbox ? '#sandbox' : ''), task);
  await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.003, NOW(), 1)', [key, endpoint, JSON.stringify(task), JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, result: [result] }] })]);
}

// ---------- 1. pixels ----------
test('pixel widths and Google-style truncation', () => {
  assert.equal(px.textWidth('aaaa', 20), 44.5); // 4 x 556/1000 x 20
  const short = px.measureSnippet({ title: 'Roof Repair Richmond KY', description: 'Short.' }, 'desktop');
  assert.equal(short.title.truncated, false);
  assert.equal(short.title.text, 'Roof Repair Richmond KY');
  const long = 'Flat Roof Repair and Replacement in Lexington and Richmond Kentucky for Homes and Businesses';
  const m = px.measureSnippet({ title: long, description: 'word '.repeat(60) }, 'desktop');
  assert.equal(m.title.truncated, true);
  assert.ok(m.title.text.endsWith('...'));
  assert.ok(m.title.width <= 600, `title width ${m.title.width}`);
  assert.ok(m.title.fullWidth > 600);
  assert.ok(!/\s\.\.\.$/.test(m.title.text), 'cut at a word boundary, no space before the ellipsis');
  assert.ok(long.startsWith(m.title.text.slice(0, -3)));
  // mobile description limit is narrower than desktop
  const desc = 'Same-week flat roof repair across Madison and Fayette counties. '.repeat(3);
  const d = px.measureSnippet({ description: desc }, 'desktop');
  const mo = px.measureSnippet({ description: desc }, 'mobile');
  assert.ok(mo.description.text.length < d.description.text.length);
  assert.ok(mo.description.width <= 680 && d.description.width <= 920);
  assert.equal(px.breadcrumb('https://www.example.com/roofing/flat-roof/'), 'example.com › roofing › flat-roof');
  assert.equal(px.boldTerms('Flat roof <repair> here', 'flat roof repair'), '<b>Flat</b> <b>roof</b> &lt;<b>repair</b>&gt; here');
});

test('serp simulator prefills from an own fetch and makes no data call', async () => {
  const s = await seed();
  const saved = qt.deps.fetchPage;
  qt.deps.fetchPage = async (url) => ({ status: 200, finalUrl: url, html: '<html><head><title>Flat Roof Repair | CRR</title><meta name="description" content="Flat roof repair in Richmond."></head><body></body></html>' });
  try {
    const dfs = fakeDfs(() => { throw new Error('no call expected'); });
    const vm = await getTool('seo/serp-simulator').handler(ctx(s, { url: 'https://acmeroofing.example/flat/', keyword: 'flat roof' }, {}, dfs));
    assert.equal(vm.state, 'ok');
    assert.equal(vm.extra.title, 'Flat Roof Repair | CRR');
    assert.match(vm.extra.html.dDesc, /<b>Flat<\/b> <b>roof<\/b>/);
    assert.equal(dfs.calls.length, 0);
    assert.equal(vm.source.cost, 0);
  } finally { qt.deps.fetchPage = saved; }
});

// ---------- 2. SERP checker ----------
test('serp checker: priced before Run, one call on Run, cache-only plain load', async () => {
  const s = await seed();
  const h = getTool('seo/serp-checker').handler;
  const dfs = fakeDfs((ep, task) => ({ result: [SERP(task.keyword)] }));
  // plain load / bare ?run=1: price only, no call
  let vm = await h(ctx(s, { keyword: 'Roof Repair' }, {}, dfs));
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /\$0\.003\b/);
  assert.ok(vm.extra.needRun);
  vm = await h(ctx(s, { keyword: 'Roof Repair', run: true }, { run: '1' }, dfs));
  assert.equal(dfs.calls.length, 0, 'a bare run=1 never spends');
  // explicit Run: exactly one advanced SERP call at depth 100
  vm = await h(ctx(s, { keyword: 'Roof Repair', run: true }, { run: '1', f: '1' }, dfs));
  assert.equal(dfs.calls.length, 1);
  assert.equal(dfs.calls[0].endpoint, 'serp/google/organic/live/advanced');
  assert.equal(dfs.calls[0].task.depth, 100);
  assert.equal(dfs.calls[0].task.keyword, 'roof repair');
  assert.equal(dfs.calls[0].opts.ttlDays, 1);
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].value, 2);
  assert.ok(vm.tables[0].rows.some((r) => r.ours === 'ours' && r.type === 'Local pack'));
  assert.deepEqual(vm.tables[1].rows.map((r) => r.feature).sort(), ['AI overview', 'Local pack', 'People also ask']);
  // plain load with a cached answer: rows at $0, no call
  const dfs2 = fakeDfs(() => { throw new Error('no call expected'); });
  await putCache(qt.SERP_ADV, qt.serpTask('roof repair', s.project.location_code, 'desktop'), SERP('roof repair'));
  vm = await h(ctx(s, { keyword: 'roof repair' }, {}, dfs2));
  assert.equal(dfs2.calls.length, 0);
  assert.equal(vm.state, 'ok');
  assert.equal(vm.source.cost, 0);
  assert.equal(vm.source.cached, true);
});

// ---------- 3. rank checker ----------
test('rank checker parses the domain position and prices the batch', async () => {
  const r = qt.rankRow('flat roof', SERP('flat roof'), 'acmeroofing.example');
  assert.equal(r.position, 2);
  assert.equal(r.top1, 'rival.com');
  assert.ok(r.features.includes('Local pack'));
  assert.equal(qt.rankRow('x', { items: [{ type: 'organic', rank_group: 1, domain: 'a.com' }] }, 'acmeroofing.example').positionText, '>100');
  const parsed = qt.parseKeywordList(`A\nb, a\n${Array.from({ length: 25 }, (_, i) => `k${i}`).join('\n')}`);
  assert.equal(parsed.keywords.length, 20);
  assert.equal(parsed.keywords[0], 'a');
  assert.equal(parsed.dropped, 7);

  const s = await seed();
  const h = getTool('seo/rank-checker').handler;
  const dfs = fakeDfs((ep, task) => ({ result: [task.keyword === 'flat roof' ? SERP('flat roof') : { items: [{ type: 'organic', rank_group: 1, domain: 'rival.com', url: 'https://rival.com/' }] }] }));
  let vm = await h(ctx(s, { run: true }, { keywords: 'flat roof\nroof repair', run: '1' }, dfs));
  assert.equal(dfs.calls.length, 0);
  assert.match(vm.message, /2 live SERP call\(s\).*\$0\.006\b/);
  vm = await h(ctx(s, { run: true }, { keywords: 'flat roof\nroof repair', run: '1', f: '1' }, dfs));
  assert.equal(dfs.calls.length, 2);
  assert.deepEqual(vm.tables[0].rows.map((x) => x.positionText), ['2', '>100']);
  assert.equal(vm.state, 'ok');
});

// ---------- 4. sitemap ----------
test('sitemap XML from crawl rows: indexable 200 HTML, canonical to self', async () => {
  const rows = [
    { url: 'https://crr.com/', final_url: 'https://crr.com/', status: 200, content_type: 'text/html', canonical: 'https://crr.com/', noindex: 0, depth: 0 },
    { url: 'https://crr.com/a?x=1&y=2', final_url: null, status: 200, content_type: 'text/html', canonical: null, noindex: 0, depth: 1 },
    { url: 'https://crr.com/noindex', status: 200, content_type: 'text/html', noindex: 1, depth: 1 },
    { url: 'https://crr.com/canon', status: 200, content_type: 'text/html', canonical: 'https://crr.com/', noindex: 0, depth: 1 },
    { url: 'https://crr.com/404', status: 404, content_type: 'text/html', noindex: 0, depth: 1 },
    { url: 'https://crr.com/old', final_url: 'https://crr.com/new', status: 200, content_type: 'text/html', noindex: 0, depth: 1 },
    { url: 'https://crr.com/file.pdf', status: 200, content_type: 'application/pdf', noindex: 0, depth: 1 },
    { url: 'https://crr.com/b/', status: 200, content_type: 'text/html', canonical: 'https://crr.com/b', noindex: 0, depth: 2, lastmod: '2026-09-30T10:00:00Z' },
  ];
  const e = qt.sitemapEntries(rows);
  assert.deepEqual(e.map((x) => x.loc), ['https://crr.com/', 'https://crr.com/a?x=1&y=2', 'https://crr.com/b/']);
  const xml = qt.sitemapXml(e);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<loc>https:\/\/crr.com\/a\?x=1&amp;y=2<\/loc>/);
  assert.match(xml, /<url><loc>https:\/\/crr.com\/b\/<\/loc><lastmod>2026-09-30<\/lastmod><\/url>/);
  assert.equal((xml.match(/<url>/g) || []).length, 3);

  const s = await seed();
  let vm = await getTool('seo/sitemap-generator').handler(ctx(s));
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /Run Site Audit first/);
  const c = await q('INSERT INTO crawls (project_id, state, finished_at) VALUES (?, "done", NOW())', [s.project.id]);
  for (const r of rows.slice(0, 3)) await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, final_url, status, content_type, canonical, noindex, depth) VALUES (?, ?, SHA2(?, 256), ?, ?, ?, ?, ?, ?)', [c.insertId, r.url, r.url, r.final_url || null, r.status, r.content_type, r.canonical || null, r.noindex, r.depth]);
  vm = await getTool('seo/sitemap-generator').handler(ctx(s));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].value, 2);
  assert.equal(vm.extra.xmlHref, `/x/sitemap/${s.project.id}.xml`);
});

// ---------- 5. GBP description ----------
test('gbp description: needs-key card, then the gate with an injected completion', async () => {
  const s = await seed();
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [s.project.id, JSON.stringify({ profile: { title: 'Acme Roofing', category: 'Roofing contractor', place_id: 'ChIJabc', cid: '123', address_info: { city: 'Richmond' } } })]);
  const h = getTool('local/gbp-description').handler;
  let vm = await h(ctx(s, { run: true }, { run: '1', f: '1' }));
  assert.equal(vm.state, 'needs');
  assert.equal(vm.needs.envVar, 'ANTHROPIC_API_KEY');
  assert.ok(vm.tables[0].rows.some((r) => r.fact === 'Primary category' && r.value === 'Roofing contractor'));

  config.anthropicKey = 'k';
  const good = 'Acme Roofing is a roofing contractor in Richmond, Kentucky, repairing flat and shingle roofs for homes and small businesses. Our crew inspects the roof, explains what failed and fixes the cause. We serve Madison County and Lexington.';
  const bad = 'CALL NOW 859-555-0100 for roof repair at acmeroofing.example.';
  const replies = [JSON.stringify({ variants: [good, bad] }), `\`\`\`json\n${JSON.stringify({ variants: [good, good.replace('Acme Roofing is', 'Serving Richmond, Acme Roofing is')] })}\n\`\`\``];
  const prompts = [];
  const saved = qt.deps.claude;
  qt.deps.claude = async (a) => { prompts.push(a); return { text: replies.shift(), usage: { input: 10, output: 20 }, model: 'm' }; };
  try {
    // the gate itself
    const g = qt.gateDescription(bad, { name: 'Acme Roofing', category: 'Roofing contractor' });
    assert.equal(g.ok, false);
    assert.ok(g.blocks.some((b) => /phone/i.test(b.message)));
    assert.ok(g.blocks.some((b) => /URL or domain/.test(b.message)));
    assert.ok(g.blocks.some((b) => /ALL CAPS/.test(b.message)));
    assert.ok(qt.gateDescription('roof '.repeat(10), {}).blocks.some((b) => /stuffing/.test(b.message)));
    assert.ok(qt.gateDescription('a'.repeat(751), {}).blocks.some((b) => /751 characters/.test(b.message)));
    assert.equal(qt.gateDescription(good, { name: 'Acme Roofing', category: 'Roofing contractor' }).ok, true);

    vm = await h(ctx(s, { run: true }, { run: '1', f: '1', notes: 'Serves Berea' }));
    assert.equal(prompts.length, 2, 'one retry after the gate blocked variant B');
    assert.match(prompts[0].user, /Roofing contractor/);
    assert.match(prompts[0].user, /Serves Berea/);
    assert.match(prompts[1].user, /rejected by the publish gate/);
    assert.equal(vm.state, 'ok');
    assert.equal(vm.extra.latest.variants.length, 2);
    assert.ok(vm.extra.latest.variants.every((v) => v.gate.ok && v.gate.chars <= 750));
    assert.equal(vm.extra.latest.variants[0].lead, good.slice(0, 250));
    // plain load reads the stored drafts, no new call
    vm = await h(ctx(s));
    assert.equal(prompts.length, 2);
    assert.equal(vm.extra.latest.variants.length, 2);
  } finally { qt.deps.claude = saved; }
});

// ---------- 6. review link ----------
test('review link: URL building, stored place id, priced lookup', async () => {
  assert.deepEqual(qt.reviewLinks({ placeId: 'ChIJ a+b', cid: '987' }), { writeReview: 'https://search.google.com/local/writereview?placeid=ChIJ%20a%2Bb', mapsCid: 'https://maps.google.com/?cid=987' });
  assert.deepEqual(qt.reviewLinks({}), { writeReview: null, mapsCid: null });
  const s = await seed();
  const h = getTool('local/review-link').handler;
  const dfs = fakeDfs(() => ({ result: [{ items: [{ type: 'google_business_info', title: 'Acme Roofing', place_id: 'ChIJxyz', cid: '555' }] }] }));
  let vm = await h(ctx(s, {}, {}, dfs));
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /\$0\.003\b/);
  assert.equal(dfs.calls.length, 0);
  vm = await h(ctx(s, { run: true }, { run: '1', f: '1' }, dfs));
  assert.equal(dfs.calls.length, 1);
  assert.equal(dfs.calls[0].endpoint, 'business_data/google/my_business_info/live');
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.links.writeReview, 'https://search.google.com/local/writereview?placeid=ChIJxyz');
  assert.equal(vm.extra.links.mapsCid, 'https://maps.google.com/?cid=555');
  vm = await h(ctx(s, { run: true }, { run: '1', f: '1' }, dfs));
  assert.equal(dfs.calls.length, 1, 'a stored place id is never re-fetched');
});

// ---------- 7. pages ----------
test('all six quick-tool pages render 200 for an authed owner; sitemap route is scoped', async () => {
  const res0 = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'q7@example.com', password: 'longenough123', name: 'Q7', workspace: 'Q7 Co' } });
  const cookie = cookieFrom(res0);
  await q("UPDATE users SET ui_mode = 'advanced' WHERE email = 'q7@example.com'"); // prices are shown in Advanced mode
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  const project = await one('SELECT * FROM projects');
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [project.id, JSON.stringify({ profile: { title: 'CRR', place_id: 'ChIJpage', cid: '42' } })]);
  const saved = qt.deps.fetchPage;
  qt.deps.fetchPage = async (url) => ({ status: 200, finalUrl: url, html: '<title>Roof</title><meta name="description" content="Repairs.">' });
  try {
    const get = (url) => app.inject({ method: 'GET', url, headers: { cookie } });
    const pages = [
      [`/seo/serp-simulator?project=${project.id}&url=https://acmeroofing.example/&run=1`, /Edit the snippet/],
      [`/seo/serp-simulator?project=${project.id}&title=Hello&description=World&keyword=world`, /<b>World<\/b>/],
      [`/seo/serp-checker?project=${project.id}&keyword=roof+repair&run=1`, /Run for about \$0\.003\b/],
      [`/seo/rank-checker?project=${project.id}&keywords=roof+repair`, /Domain and keywords/],
      [`/seo/sitemap-generator?project=${project.id}`, /Run Site Audit first/],
      [`/local/gbp-description?project=${project.id}`, /ANTHROPIC_API_KEY/],
      [`/local/review-link?project=${project.id}`, /writereview\?placeid=ChIJpage[\s\S]*cdnjs\.cloudflare\.com\/ajax\/libs\/qrcodejs/],
    ];
    for (const [url, re] of pages) {
      const res = await get(url);
      assert.equal(res.statusCode, 200, url);
      assert.match(res.body, re, url);
    }
    let res = await get(`/x/sitemap/${project.id}.xml`);
    assert.equal(res.statusCode, 404);
    const c = await q('INSERT INTO crawls (project_id, state, finished_at) VALUES (?, "done", NOW())', [project.id]);
    await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status, content_type, noindex) VALUES (?, "https://acmeroofing.example/", SHA2("x", 256), 200, "text/html", 0)', [c.insertId]);
    res = await get(`/x/sitemap/${project.id}.xml`);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type'], /application\/xml/);
    assert.match(res.body, /<loc>https:\/\/acmeroofing.example\/<\/loc>/);
    res = await get(`/x/sitemap/${project.id + 999}.xml`);
    assert.equal(res.statusCode, 404);
    res = await app.inject({ method: 'GET', url: `/x/sitemap/${project.id}.xml` });
    assert.equal(res.statusCode, 302);
  } finally { qt.deps.fetchPage = saved; }
});
