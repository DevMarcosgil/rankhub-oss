import { browserRequest } from './helpers.js';
// Phase D Content toolkit: text engine fixtures + handlers with a fake DataForSEO and an injected Claude.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { config } = await import('../src/config.js');
const text = await import('../src/engines/content-text.js');
const content = await import('../src/tools/content.js');
const claude = await import('../src/integrations/claude.js');

const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "CRR", "acmeroofing.example", 1017818, "Lexington KY")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}

function fakeDfs(responder) {
  const calls = [];
  return { calls, call: async (endpoint, task) => { calls.push({ endpoint, task }); const r = await responder(endpoint, task); if (r instanceof Error) throw r; return { result: r.result ?? [], cost: r.cost ?? 0.003, cached: !!r.cached, fetchedAt: new Date(), task, raw: {}, noResults: !!r.noResults }; }, items: (res) => res?.result?.[0]?.items || [], isConfigured: () => true };
}

function ctx(s, input = {}, query = {}, dfs = fakeDfs(() => ({ result: [] }))) {
  return { req: { query }, user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { domain: s.project.domain, keyword: '', url: '', competitors: [], location: s.project.location_code, device: 'desktop', date: '30d', prompt: '', run: false, ...input }, dfs, log: { info() {}, error() {} } };
}

const SERP = { result: [{ items: [
  { type: 'paid', rank_group: 1, domain: 'ads.example', title: 'Roof Repair Today', description: 'Book online.', url: 'https://ads.example' },
  { type: 'organic', rank_group: 1, domain: 'a.com', url: 'https://a.com/1', title: 'Roof repair Lexington KY: costs and options', description: 'Flat roof repair and shingle roof repair costs in Lexington.' },
  { type: 'organic', rank_group: 2, domain: 'b.com', url: 'https://b.com/2', title: 'Emergency roof repair Lexington', description: 'Leak repair, flat roof repair, storm damage.' },
  { type: 'organic', rank_group: 3, domain: 'c.com', url: 'https://c.com/3', title: 'Roof repair contractors near Lexington', description: 'Compare roof repair quotes; flat roof repair specialists.' },
  { type: 'people_also_ask', items: [{ type: 'people_also_ask_element', title: 'How much does roof repair cost in Kentucky?' }] },
  { type: 'related_searches', items: ['roof repair near me', 'flat roof repair cost'] },
] }], cost: 0.0027 };

// ---------- pure: text engine ----------
test('htmlToText strips chrome and keeps title, headings and word count', () => {
  const t = text.htmlToText('<html><head><title>Roof Repair | CRR</title><meta name="description" content="Desc"></head><body><nav>Home About</nav><script>x()</script><main><h1>Roof Repair in Lexington</h1><p>We fix flat roofs and shingle roofs.</p><h2>Pricing</h2></main><footer>foot</footer></body></html>');
  assert.equal(t.title, 'Roof Repair | CRR');
  assert.equal(t.metaDescription, 'Desc');
  assert.deepEqual(t.headings.map((h) => h.text), ['Roof Repair in Lexington', 'Pricing']);
  assert.doesNotMatch(t.text, /Home About|foot|x\(\)/);
  assert.equal(t.wordCount, 12);
});

test('Flesch: fixture sentence scores 116.1 and syllable heuristic behaves', () => {
  assert.equal(text.countSyllables('cat'), 1);
  assert.equal(text.countSyllables('roofing'), 2);
  assert.equal(text.countSyllables('estimate'), 3);
  assert.equal(text.countSyllables('Kentucky'), 3);
  const f = text.flesch('The cat sat on the mat.');
  assert.equal(f.words, 6);
  assert.equal(f.sentences, 1);
  assert.equal(f.syllables, 6);
  assert.equal(f.score, 116.1); // 206.835 - 1.015*6 - 84.6*1
  const hard = text.flesch('Comprehensive infrastructure modernization initiatives necessitate interdisciplinary collaboration across organizational boundaries.');
  assert.ok(hard.score < 0, `hard sentence scored ${hard.score}`);
  assert.equal(hard.grade, 'very difficult (graduate)');
  assert.equal(text.flesch('').score, null);
});

test('termFrequency, sharedTerms and coverage', () => {
  const tf = text.termFrequency('Roof repair and roof repair again; the roof.');
  assert.equal(tf[0].term, 'roof');
  assert.equal(tf[0].count, 3);
  assert.ok(tf.some((t) => t.term === 'roof repair' && t.count === 2));
  const shared = text.sharedTerms(['flat roof repair cost', 'flat roof repair leak', 'roof repair quote'], { minDocs: 2 });
  assert.equal(shared[0].term, 'roof');
  assert.ok(shared.some((t) => t.term === 'flat' && t.docs === 2));
  assert.ok(!shared.some((t) => t.term === 'quote'));
  const cov = text.coverage('We do flat roof work.', [{ term: 'flat' }, { term: 'roof' }, { term: 'leak' }]);
  assert.equal(cov.percent, 67);
  assert.equal(cov.rows[2].status, 'missing');
});

test('clusterIdeas groups by head word outside the seed and pulls out questions', () => {
  const { clusters, questions } = content.clusterIdeas('roof repair', [
    { keyword: 'roof repair cost', volume: 500 }, { keyword: 'roof repair cost calculator', volume: 100 }, { keyword: 'emergency roof repair', volume: 300 },
    { keyword: 'how much is roof repair', volume: 200 }, { keyword: 'roof repair', volume: 900 },
  ]);
  assert.equal(clusters[0].head, 'core');
  assert.equal(clusters[1].head, 'cost');
  assert.equal(clusters[1].count, 2);
  assert.equal(clusters[1].volume, 600);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].keyword, 'how much is roof repair');
});

test('claude client: needs when unconfigured; parses text and usage from an injected fetch; brand rules ride in the system prompt', async () => {
  assert.equal(claude.isConfigured(), false);
  await assert.rejects(() => claude.complete({ user: 'hi' }), (e) => e.code === 'needs_credentials');
  config.anthropicKey = 'k';
  let sent = null;
  const fetch = async (url, init) => { sent = { url, init, body: JSON.parse(init.body) }; return { ok: true, status: 200, json: async () => ({ model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hello.' }], usage: { input_tokens: 12, output_tokens: 3 } }) }; };
  const out = await claude.complete({ system: 'Sys', user: 'hi', maxTokens: 50, fetch });
  assert.equal(out.text, 'Hello.');
  assert.deepEqual(out.usage, { input: 12, output: 3 });
  assert.equal(sent.init.headers['anthropic-version'], '2023-06-01');
  assert.equal(sent.init.headers['x-api-key'], 'k');
  assert.equal(sent.body.max_tokens, 50);
  assert.match(sent.body.system, /^Sys/);
  assert.match(sent.body.system, /No profanity/);
  assert.match(sent.body.system, /No politics/);
  const bad = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: 'invalid x-api-key' } }) });
  await assert.rejects(() => claude.complete({ user: 'hi', fetch: bad }), /401/);
  assert.deepEqual(claude.parseJsonLoose('Sure:\n```json\n[{"a":1}]\n```'), [{ a: 1 }]);
  assert.equal(claude.parseJsonLoose('no json here'), null);
});

// ---------- handlers ----------
test('article-generator: needs without a key; with an injected Claude it saves a draft and reports words', async () => {
  const s = await seed();
  const none = await getTool('content/article-generator').handler(ctx(s, { run: true, keyword: 'flat roof repair' }));
  assert.equal(none.state, 'needs');
  assert.equal(none.needs.envVar, 'ANTHROPIC_API_KEY');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM content_docs')).n), 0);
  config.anthropicKey = 'k';
  let args;
  content.deps.claude = async (a) => { args = a; return { text: '# Flat roof repair\n\nWe repair flat roofs in Lexington. ' + 'word '.repeat(40), usage: { input: 200, output: 60 }, model: 'm', truncated: false }; };
  const vm = await getTool('content/article-generator').handler(ctx(s, { run: true, keyword: 'flat roof repair' }, { words: '600', notes: 'We are open Saturdays.' }));
  assert.equal(vm.state, 'ok');
  assert.match(args.user, /open Saturdays/);
  assert.match(args.system, /600 words/);
  assert.equal(vm.extra.doc.kind, 'draft');
  assert.equal(vm.kpis[2].value, 1);
  assert.equal(vm.tables[0].rows.length, 1);
});

test('optimizer: fetches the page, pulls the cached SERP and scores coverage + placement', async () => {
  const s = await seed();
  content.deps.fetchPage = async () => ({ html: '<html><head><title>Flat roof repair Lexington</title></head><body><h1>Flat roof repair</h1><p>We repair leaks on flat roofs in Lexington. Storm damage too.</p></body></html>', finalUrl: 'https://acmeroofing.example/flat-roof-repair', bytes: 200 });
  const dfs = fakeDfs((endpoint, task) => { assert.equal(endpoint, 'serp/google/organic/live/advanced'); assert.equal(task.depth, 10); assert.equal(task.location_code, 1017818); return SERP; });
  const vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeroofing.example/flat-roof-repair', keyword: 'flat roof repair' }, {}, dfs));
  assert.equal(vm.state, 'ok');
  assert.equal(dfs.calls.length, 1);
  const terms = vm.tables[1].rows.map((r) => r.term);
  assert.ok(terms.includes('roof') && terms.includes('repair') && terms.includes('flat'), terms.join(','));
  assert.ok(vm.tables[1].rows.find((r) => r.term === 'flat').onPage >= 1);
  const placement = Object.fromEntries(vm.tables[0].rows.map((r) => [r.where, r.status]));
  assert.equal(placement['Title tag'], 'yes');
  assert.equal(placement['H1'], 'yes');
  assert.equal(placement['URL path'], 'yes');
  assert.equal(placement['Meta description'], 'missing');
  assert.equal(vm.tables[2].rows.length, 3);
  assert.equal(vm.source.cost, 0.0027);
  const bad = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://x', keyword: 'k' }, {}, fakeDfs(() => Object.assign(new Error('DataForSEO credentials are not configured'), { code: 'needs_credentials' }))));
  assert.equal(bad.state, 'needs');
});

test('topic-finder: one Labs keyword_ideas call at the national code, clusters and questions', async () => {
  const s = await seed();
  const dfs = fakeDfs((endpoint, task) => {
    assert.equal(endpoint, 'dataforseo_labs/google/keyword_ideas/live');
    assert.deepEqual(task.keywords, ['roof repair']);
    assert.equal(task.location_code, 2840);
    return { result: [{ items: [
      { keyword: 'roof repair cost', keyword_info: { search_volume: 500, cpc: 4.2 }, keyword_properties: { keyword_difficulty: 30 }, search_intent_info: { main_intent: 'commercial' } },
      { keyword: 'how to repair a roof', keyword_info: { search_volume: 200 }, keyword_properties: {}, search_intent_info: { main_intent: 'informational' } },
    ] }], cost: 0.0101 };
  });
  const vm = await getTool('content/topic-finder').handler(ctx(s, { run: true, keyword: 'roof repair' }, {}, dfs));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].value, 2);
  assert.equal(vm.kpis[2].value, 1);
  assert.equal(vm.tables[1].rows[0].keyword, 'how to repair a roof');
  assert.equal(vm.source.cost, 0.0101);
  const empty = await getTool('content/topic-finder').handler(ctx(s, { run: true, keyword: 'zzz' }, {}, fakeDfs(() => ({ result: [], noResults: true }))));
  assert.equal(empty.state, 'empty');
});

test('brief-generator: raw brief without a key (state ok + needs), outline saved with an injected Claude', async () => {
  const s = await seed();
  const dfs = fakeDfs(() => SERP);
  const raw = await getTool('content/brief-generator').handler(ctx(s, { run: true, keyword: 'roof repair lexington' }, {}, dfs));
  assert.equal(raw.state, 'ok');
  assert.equal(raw.needs.envVar, 'ANTHROPIC_API_KEY');
  assert.equal(raw.tables[1].rows[0].q, 'How much does roof repair cost in Kentucky?');
  assert.equal(raw.tables[3].rows.length, 2);
  assert.equal(raw.extra.doc, null);
  config.anthropicKey = 'k';
  content.deps.claude = async (a) => { assert.match(a.user, /People also ask:\nHow much/); return { text: '## Outline\n- Intro', usage: { input: 1, output: 1 }, model: 'm' }; };
  const vm = await getTool('content/brief-generator').handler(ctx(s, { run: true, keyword: 'roof repair lexington' }, {}, dfs));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.doc.kind, 'brief');
  assert.equal(pj((await one('SELECT meta FROM content_docs')).meta).serp.organic.length, 3);
});

test('repurpose: from a saved doc with an injected Claude; my-content lists and opens it', async () => {
  const s = await seed();
  await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body, meta) VALUES (?, ?, "draft", "Draft: x", "Body about flat roofs in Lexington.", "{}")', [s.workspace.id, s.project.id]);
  const d = await one('SELECT id FROM content_docs');
  const none = await getTool('content/repurpose').handler(ctx(s, { run: true }, { doc: String(d.id), format: 'email' }));
  assert.equal(none.state, 'needs');
  config.anthropicKey = 'k';
  content.deps.claude = async (a) => { assert.match(a.user, /flat roofs in Lexington/); assert.match(a.system, /customer email/); return { text: 'Subject: Roofs\n\nBody.', usage: { input: 1, output: 1 }, model: 'm' }; };
  const vm = await getTool('content/repurpose').handler(ctx(s, { run: true }, { doc: String(d.id), format: 'email' }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.doc.kind, 'repurpose');
  const list = await getTool('content/my-content').handler(ctx(s, {}, {}));
  assert.equal(list.tables[0].rows.length, 2);
  const open = await getTool('content/my-content').handler(ctx(s, {}, { doc: String(vm.extra.doc.id) }));
  assert.match(open.extra.doc.body, /Subject: Roofs/);
  const dash = await getTool('content/dashboard').handler(ctx(s));
  assert.equal(dash.kpis[0].value, 2);
});

test('all Content pages render 200 through the app, honest states, no draft without a key', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'c@example.com', password: 'longenough123', name: 'C', workspace: 'C Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017818' } });
  for (const [slug, re] of [['dashboard', /No documents yet/], ['article-generator', /ANTHROPIC_API_KEY/], ['optimizer', /Enter the page URL/], ['repurpose', /ANTHROPIC_API_KEY/], ['topic-finder', /seed keyword/], ['brief-generator', /Enter the target keyword/], ['my-content', /Nothing saved yet/]]) {
    const r = await app.inject({ method: 'GET', url: `/content/${slug}`, headers: { cookie } });
    assert.equal(r.statusCode, 200, `${slug} -> ${r.statusCode}`);
    assert.match(r.body, re, slug);
    assert.match(r.body, /Source:/);
  }
  const ws = await one('SELECT id FROM workspaces');
  await q('INSERT INTO content_docs (workspace_id, kind, title, body, meta) VALUES (?, "brief", "Brief: roof", "## Outline", "{}")', [ws.id]);
  const doc = await one('SELECT id FROM content_docs');
  const r = await app.inject({ method: 'GET', url: `/content/my-content?doc=${doc.id}`, headers: { cookie } });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /## Outline/);
  const csv = await app.inject({ method: 'GET', url: '/content/my-content?format=csv&table=0', headers: { cookie } });
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /Brief: roof/);
});
