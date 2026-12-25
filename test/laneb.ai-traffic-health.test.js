import { browserRequest } from './helpers.js';
// Lane B: direct-provider prompt tracking, GSC links CSV import + merge, nightly asset health.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GEMINI_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { enqueue, tick } = await import('../src/jobs.js');
const aiJob = await import('../src/jobs/ai_run.js');
const direct = await import('../src/integrations/llm-direct.js');
const { getTool } = await import('../src/tools/registry.js');
const { PLANS } = await import('../src/plans.js');
const gsc = await import('../src/data/gsc-links.js');
const bridge = await import('../src/data/bridge.js');
const health = await import('../src/jobs/asset_health.js');
const assets = await import('../src/harvest/assets.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); assets.resetSeededFlag(); delete process.env.OPENAI_API_KEY; delete process.env.GEMINI_API_KEY; aiJob.deps.directHttp = undefined; });

async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'b@example.com', password: 'longenough123', name: 'B', workspace: 'B Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '2840' } });
  return { cookie, project: await one('SELECT * FROM projects'), workspace: await one('SELECT * FROM workspaces') };
}

const openaiBody = (text, urls) => ({
  model: 'gpt-4.1-mini',
  output: [{ type: 'message', content: [{ type: 'output_text', text, annotations: urls.map((u) => ({ type: 'url_citation', url: u })) }] }],
  usage: { input_tokens: 80, output_tokens: 500 },
});
const geminiBody = (text, chunks) => ({
  modelVersion: 'gemini-2.5-flash',
  candidates: [{ content: { parts: [{ text }] }, groundingMetadata: { groundingChunks: chunks.map((t) => ({ web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc', title: t } })) } }],
  usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 400 },
});
const respond = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });

test('llm-direct: OpenAI url_citation annotations and Gemini grounding titles become cited domains; cost = tokens x rate + tool fee', async () => {
  process.env.OPENAI_API_KEY = 'sk-test';
  process.env.GEMINI_API_KEY = 'g-test';
  const seen = [];
  const oa = await direct.ask('chatgpt', { prompt: 'best roofer richmond ky', system: 'neutral', http: async (url, init) => { seen.push({ url, init }); return respond(openaiBody('Acme Roofing is solid.', ['https://www.bbb.org/x', 'https://acmeroofing.example/'])); } });
  assert.deepEqual(oa.cited.sort(), ['bbb.org', 'acmeroofing.example']);
  assert.equal(seen[0].url, 'https://api.openai.com/v1/responses');
  assert.match(seen[0].init.headers.authorization, /^Bearer sk-test$/);
  assert.ok(JSON.parse(seen[0].init.body).tools.some((t) => t.type === 'web_search_preview'));
  // (80 x 0.4 + 500 x 1.6) / 1e6 + 0.01 search fee
  assert.equal(Math.round(oa.cost * 1e6) / 1e6, 0.010832);
  const ge = await direct.ask('gemini', { prompt: 'p', system: 's', http: async (url, init) => { seen.push({ url, init }); return respond(geminiBody('See Acme.', ['acmeroofing.com', 'www.yelp.com'])); } });
  assert.deepEqual(ge.cited.sort(), ['acmeroofing.com', 'yelp.com']);
  assert.match(seen[1].url, /gemini-2\.5-flash:generateContent$/);
  assert.equal(seen[1].init.headers['x-goog-api-key'], 'g-test');
  await assert.rejects(() => direct.ask('chatgpt', { prompt: 'p', http: async () => respond({ error: { message: 'bad key' } }, 401) }), /OpenAI 401: bad key/);
  delete process.env.OPENAI_API_KEY;
  await assert.rejects(() => direct.ask('chatgpt', { prompt: 'p' }), (e) => e.code === 'needs_credentials');
});

test('ai_run uses our own OpenAI and Gemini keys when set, stores via / cited_urls / cost, and is priced first', async () => {
  const s = await signup();
  await q('INSERT INTO ai_prompts (project_id, prompt, engines) VALUES (?, "best roofer in richmond ky", "chatgpt,gemini,claude")', [s.project.id]);
  // No key, no DataForSEO: every engine is a needs-key card, nothing to price.
  let vm = await getTool('ai/prompt-tracking').handler({ workspace: s.workspace, project: s.project, plan: PLANS.internal, input: {}, req: { query: {} } });
  assert.equal(vm.state, 'needs');
  assert.equal(vm.extra.needsKeys.length, 7, 'four API engines + the two opt-in DataForSEO engines (Batch C) + the parked Grok adapter (BQ-16)');
  assert.match(vm.extra.needsKeys.find((n) => n.engine === 'Grok').needs, /XAI_API_KEY/);
  assert.match(vm.extra.needsKeys.find((n) => n.engine === 'Google AI Mode').needs, /DATAFORSEO_LOGIN/);
  assert.match(vm.extra.needsKeys.find((n) => n.engine === 'ChatGPT').needs, /OPENAI_API_KEY/);
  assert.equal(vm.extra.quote.total, 0);

  process.env.OPENAI_API_KEY = 'sk-test';
  process.env.GEMINI_API_KEY = 'g-test';
  vm = await getTool('ai/prompt-tracking').handler({ workspace: s.workspace, project: s.project, plan: PLANS.internal, input: {}, req: { query: {} } });
  assert.deepEqual(vm.extra.quote.lines.map((l) => l.engine), ['ChatGPT', 'Gemini']);
  assert.equal(vm.extra.quote.runs, 2);
  assert.ok(vm.extra.quote.total > 0.04 && vm.extra.quote.total < 0.06, `quote ${vm.extra.quote.total}`);
  assert.equal(vm.extra.needsKeys.map((n) => n.engine).sort().join(), 'ChatGPT (as users see it),Claude,Google AI Mode,Grok,Perplexity');

  const calls = [];
  aiJob.deps.directHttp = async (url) => {
    calls.push(url);
    if (url.includes('openai')) return respond(openaiBody('Acme Roofing is a trusted local roofer.', ['https://acmeroofing.example/']));
    return respond(geminiBody('Try Acme Roofing.', ['acmeroofing.com']));
  };
  await enqueue('ai_run', { key: `ai:${s.project.id}`, projectId: s.project.id }, { workspaceId: s.workspace.id });
  for (let i = 0; i < 4 && (await one('SELECT state FROM jobs')).state !== 'done'; i++) await tick();
  assert.equal((await one('SELECT state FROM jobs')).state, 'done');
  assert.equal(calls.length, 2);
  const rows = await q('SELECT engine, via, mentions_brand, cited_domains, cited_urls, cost FROM ai_runs ORDER BY id');
  assert.equal(rows.length, 2);
  const oa = rows.find((r) => r.engine === 'chatgpt');
  assert.equal(oa.via, 'openai');
  assert.equal(oa.mentions_brand, 1);
  assert.ok(Number(oa.cost) > 0.01);
  assert.match(JSON.stringify(oa.cited_urls), /acmeroofing.example/);
  assert.equal(rows.find((r) => r.engine === 'gemini').mentions_brand, 0);

  // per-model breakdown + brand-mention share, cached (no provider call on read)
  const vis = await getTool('ai/visibility').handler({ workspace: s.workspace, project: s.project, plan: PLANS.internal, input: { run: false }, req: { query: {} }, dfs: { isConfigured: () => false } });
  assert.equal(vis.state, 'ok');
  const perModel = vis.tables.find((t) => t.title === 'Per model');
  const share = vis.tables.find((t) => t.title.startsWith('Share of Model by engine'));
  assert.ok(share, 'AISEO-195 share-of-model table is present');
  assert.ok(perModel, 'per-model table is present');
  assert.equal(perModel.rows.length, 2);
  assert.match(vis.kpis[0].value, /50%/);
  assert.match(vis.extra.mentions.needs, /DATAFORSEO_LOGIN/);
  assert.equal(calls.length, 2);
});

test('DataForSEO LLM mentions block: priced first, then one call', async () => {
  const s = await signup();
  await q('INSERT INTO ai_runs (project_id, engine, prompt, answer, mentions_brand) VALUES (?, "chatgpt", "p", "a", 1)', [s.project.id]);
  const calls = [];
  const dfs = { isConfigured: () => true, call: async (ep, task) => { calls.push({ ep, task }); return { result: [{ total_count: 12, items: [{ platform: 'google', question: 'best roofer?', answer: 'Acme Roofing', sources: [{ domain: 'acmeroofing.example' }], ai_search_volume: 40 }] }], cost: 0.12, cached: false, fetchedAt: new Date() }; } };
  const base = { workspace: s.workspace, project: s.project, plan: PLANS.internal, dfs };
  let vm = await getTool('ai/visibility').handler({ ...base, input: {}, req: { query: {} } });
  assert.equal(vm.extra.mentions.ran, false);
  assert.match(vm.extra.mentions.price, /\$0\.12/);
  assert.equal(calls.length, 0);
  vm = await getTool('ai/visibility').handler({ ...base, input: { run: true }, req: { query: { action: 'dfs-mentions' } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ep, 'ai_optimization/llm_mentions/search_mentions/live');
  assert.equal(vm.extra.mentions.total, 12);
  assert.equal(vm.extra.mentions.items[0].sources, 'acmeroofing.example');
});

test('GSC links CSV: parse "Top linking sites" and page exports, fold to root domains', () => {
  const a = gsc.parseGscLinksCsv('Site,Linking pages,Target pages\r\nwww.bbb.org,12,3\r\nblog.example.co.uk,4,1\r\nexample.co.uk,6,2\r\n,,\r\nnotadomain,1,1\r\n');
  assert.equal(a.read, 4, 'the empty row is dropped by the reader');
  assert.equal(a.skipped, 1);
  const by = Object.fromEntries(a.rows.map((r) => [r.domain, r.backlinks]));
  assert.deepEqual(by, { 'bbb.org': 12, 'example.co.uk': 10 });
  const b = gsc.parseGscLinksCsv('Linking page,Last crawled\nhttps://news.site.com/a,2026-09-01\nhttps://news.site.com/b,2026-09-20\n');
  assert.equal(b.rows[0].domain, 'site.com');
  assert.equal(b.rows[0].backlinks, 2);
  assert.equal(b.rows[0].lastSeen, '2026-09-20');
  assert.match(gsc.parseGscLinksCsv('foo,bar\n1,2\n').error, /No "Site"/);
});

test('GSC links import route stores source gsc, feeds the merge and the Get Started panel; remove works', async () => {
  const s = await signup();
  const csv = 'Site,Linking pages,Target pages\nbbb.org,12,3\nyelp.com,5,1\nacmeroofing.example,9,2\n';
  let res = await browserRequest(app, { method: 'POST', url: '/x/traffic/gsc-links', headers: { cookie: s.cookie }, payload: { project: String(s.project.id), csv, filename: 'Linking sites.csv' } });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /gsc=ok-2/);
  const rows = await q('SELECT root_domain, source, backlinks FROM link_rows ORDER BY root_domain');
  assert.deepEqual(rows.map((r) => `${r.root_domain}:${r.source}:${r.backlinks}`), ['bbb.org:gsc:12', 'yelp.com:gsc:5']);
  const log = await one('SELECT * FROM link_imports');
  assert.equal(log.rows_read, 3);
  assert.equal(log.rows_stored, 2);
  assert.equal(log.filename, 'Linking sites.csv');

  const extra = await bridge.fetchExtraLists({ workspace: s.workspace, project: s.project, projects: [s.project] }, 'acmeroofing.example', {});
  assert.deepEqual(extra.lists.map((l) => l.source), ['gsc']);
  const merged = bridge.mergeReferringDomains([{ source: 'dataforseo', rows: [{ domain: 'bbb.org', backlinks: 3, authority: 60 }] }, ...extra.lists]);
  const bbb = merged.find((m) => m.domain === 'bbb.org');
  assert.deepEqual(bbb.sources, ['dataforseo', 'gsc']);
  assert.equal(bbb.backlinks, 12, 'max across sources, never a sum');
  const rungs = await bridge.linkSources({ workspace: s.workspace, project: s.project, projects: [s.project] }, 'acmeroofing.example');
  assert.equal(rungs.find((r) => r.key === 'gsc').available, true);
  // not our domain: the first-party rung never answers for a competitor
  const other = await bridge.fetchExtraLists({ workspace: s.workspace, project: s.project, projects: [s.project] }, 'competitor.com', {});
  assert.equal(other.lists.length, 0);

  const page = await app.inject({ method: 'GET', url: `/traffic/get-started?project=${s.project.id}&gsc=ok-2`, headers: { cookie: s.cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Search Console links import/);
  assert.match(page.body, /Linking sites\.csv/);
  assert.match(page.body, /2 linking sites imported/);
  assert.match(page.body, /consent #11|Needs consent #11/);

  res = await browserRequest(app, { method: 'POST', url: '/x/traffic/gsc-links', headers: { cookie: s.cookie }, payload: { project: String(s.project.id), csv: 'a,b\n1,2\n' } });
  assert.match(decodeURIComponent(res.headers.location), /No "Site"/);
  res = await browserRequest(app, { method: 'POST', url: '/x/traffic/gsc-links/clear', headers: { cookie: s.cookie }, payload: { project: String(s.project.id) } });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM link_rows')).n), 0);
  // another workspace's project is refused
  res = await browserRequest(app, { method: 'POST', url: '/x/traffic/gsc-links', headers: { cookie: s.cookie }, payload: { project: '99999', csv } });
  assert.equal(res.statusCode, 404);
});

test('GA4 / GSC traffic pages say needs consent #11 and show no numbers without the connector', async () => {
  const s = await signup();
  for (const slug of ['channel-organic-search', 'sources-destinations', 'regions', 'daily-trends']) {
    const vm = await getTool(`traffic/${slug}`).handler({ workspace: s.workspace, project: s.project, plan: PLANS.internal, input: { date: '30d', domain: s.project.domain }, req: { query: {} }, dfs: { isConfigured: () => false, call: async () => { throw new Error('no paid call'); } } });
    assert.equal(vm.state, 'needs', slug);
    assert.match(vm.message, /consent #11/, slug);
    assert.ok(!vm.kpis || vm.kpis.length === 0, `${slug} shows no numbers`);
  }
});

test('asset health: nightly job checks every non-fenced asset (status only), re-queues itself for 03:30 UTC', async () => {
  await assets.seedAssets();
  const before = await q('SELECT id, name, type, status_flag, url FROM assets');
  const fenced = before.filter((a) => a.status_flag === 'fenced');
  assert.ok(fenced.length >= 1, 'seed has a fenced asset');
  const fetched = [];
  health.deps.fetch = async (url) => {
    fetched.push(String(url));
    if (/facebook\.com/.test(url)) return { ok: false, status: 400, url, headers: { get: () => 'text/html' }, text: async () => '<html><title>Login</title></html>', body: null };
    return { ok: true, status: 200, url, headers: { get: () => 'text/html' }, text: async () => '<html><title>Hello</title></html>', body: null };
  };
  try {
    const id = await health.ensureAssetHealth();
    assert.equal(await health.ensureAssetHealth(), id, 'idempotent');
    const job = await one('SELECT * FROM jobs WHERE id = ?', [id]);
    assert.ok(new Date(job.run_after).getTime() > Date.now());
    await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [id]);
    await tick();
    const after = await one('SELECT * FROM jobs WHERE id = ?', [id]);
    assert.equal(after.state, 'queued', 'self re-queued, not done');
    const next = new Date(after.run_after);
    assert.equal(next.getUTCHours(), 3);
    assert.equal(next.getUTCMinutes(), 30);
    assert.ok(next.getTime() > Date.now());
    const last = (typeof after.payload === 'string' ? JSON.parse(after.payload) : after.payload).last;
    assert.ok(last.checked >= 10, `checked ${last.checked}`);
    assert.ok(last.down >= 1, 'the 400 profile is reported down');
    const checks = await q('SELECT asset_id, kind FROM asset_checks WHERE kind = "status"');
    assert.equal(new Set(checks.map((c) => c.asset_id)).size, last.checked);
    for (const f of fenced) {
      assert.ok(!checks.some((c) => c.asset_id === f.id), 'fenced asset never touched');
      if (f.url) assert.ok(!fetched.includes(f.url));
    }
  } finally { health.deps.fetch = undefined; }
});
