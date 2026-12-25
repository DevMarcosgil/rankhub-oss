// r11 Track E: BUG-037 (Strategy Builder + Topic Research reuse the Keyword Magic relevance filter; a Kentucky location
// that falls back to US volumes is labelled) and BUG-038 (no stopwords/page chrome in recommended terms, competitor
// fetch falls back to the next results, a saved My Content draft can be scored). Fake DataForSEO, fake page fetch.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { q } = await import('../src/db.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const text = await import('../src/engines/text.js');
const ct = await import('../src/engines/content-text.js');
const content = await import('../src/tools/content.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const kwData = (keyword, vol = 500) => ({ keyword, keyword_info: { search_volume: vol, cpc: 3, competition: 0.3 }, keyword_properties: { keyword_difficulty: 30 }, search_intent_info: { main_intent: 'commercial' } });
const IDEAS = ['roof repair', 'roof repair cost', 'metal roof repair', 'roof leak repair', 'emergency roof repair', 'flat roof repair',
  'metal fence panels', 'metal carports', 'carport kits', 'plumbing repair', 'bathroom remodel', 'bathroom remodel cost', 'roof repair near me'];
const FIX = {
  'dataforseo_labs/google/keyword_suggestions/live': (t) => [{ seed_keyword: t.keyword, seed_keyword_data: kwData(t.keyword, 2000), items: IDEAS.map((k) => kwData(k)) }],
  'dataforseo_labs/google/keyword_ideas/live': () => [{ items: IDEAS.map((k) => kwData(k)) }],
  'dataforseo_labs/google/related_keywords/live': () => [{ items: [] }],
  'serp/google/organic/live/advanced': (t) => [{ items: Array.from({ length: 6 }, (_, i) => ({ type: 'organic', rank_group: i + 1, domain: `site${i}.com`, url: `https://site${i}.com/roof-repair`, title: `Roof Repair Guide ${i}`, description: 'Read more about roof repair. Call now, our team provides roof leak repair.' })) }],
  'serp/google/organic/live/regular': (t) => [{ items: Array.from({ length: 6 }, (_, i) => ({ type: 'organic', rank_group: i + 1, domain: `site${i}.com`, url: `https://site${i}.com/roof-repair`, title: `Roof Repair Guide ${i} | Read More`, description: 'Read more about roof repair now. Our team provides roof leak repair and shingle repair.' })) }],
};
const http = async (endpoint, tasks) => {
  const f = FIX[endpoint] || (() => [{ items: [] }]);
  return { status_code: 20000, status_message: 'Ok.', cost: 0.01, tasks: [{ status_code: 20000, status_message: 'Ok.', cost: 0.01, data: tasks[0], result: f(tasks[0]) }] };
};
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }) };
const owner = { kind: 'session', user: { ui_mode: 'advanced', role: 'owner' } };
const ctx = (input = {}, extra = {}) => ({ req: { auth: owner, query: {}, method: 'POST' }, user: { id: 1 }, workspace: { id: 1, plan: 'internal' }, plan: PLANS.internal, project: null, projects: [], dfs, log: console, input: { domain: '', keyword: '', url: '', competitors: [], location: 21150, device: 'desktop', date: '30d', prompt: '', run: true, ...input }, ...extra });
const OFF = /fence|carport|plumbing|bathroom/;

test('BUG-037: Strategy Builder hides off-topic ideas with the Keyword Magic rule and labels national volumes', async () => {
  await q('INSERT INTO workspaces (id, name, slug, plan) VALUES (1, "T", "t", "internal")');
  const vm = await getTool('seo/keyword-strategy').handler(ctx({ keyword: 'roof repair' }));
  assert.equal(vm.state, 'ok');
  const kws = vm.tables[0].rows.map((r) => r.keyword);
  assert.ok(kws.includes('metal roof repair'));
  assert.ok(!kws.some((k) => OFF.test(k)), `off-topic kept: ${kws.filter((k) => OFF.test(k))}`);
  assert.ok(vm.kpis.find((k) => k.label === 'Hidden as off-topic').value >= 6);
  assert.match(vm.extra.nationalNote, /national/i);
  assert.match(vm.extra.nationalNote, /Kentucky/);
});

test('BUG-037: Topic Research subtopics drop plumbing and bathrooms and say volumes are national', async () => {
  const vm = await getTool('seo/topic-research').handler(ctx({ keyword: 'roof repair' }));
  assert.equal(vm.state, 'ok');
  const all = vm.tables[0].rows.flatMap((r) => [r.name, r.top, r.examples]).join(' | ');
  assert.ok(!OFF.test(all), `off-topic subtopic: ${all}`);
  assert.match(vm.extra.nationalNote || '', /national/i);
  const us = await getTool('seo/topic-research').handler(ctx({ keyword: 'roof repair', location: 2840 }));
  assert.equal(us.extra.nationalNote, null, 'no label when the asked location is the country');
});

test('BUG-038: recommended terms carry no stopwords or page chrome', () => {
  const docs = Array.from({ length: 4 }, () => 'Read more about roof repair now. Our team provides roof leak repair. Click here to learn more.');
  const terms = text.extractTerms(docs, { top: 30, minDf: 2 }).map((t) => t.term);
  for (const bad of ['read more', 'more', 'now', 'provides', 'read', 'click', 'here']) assert.ok(!terms.includes(bad), `${bad} recommended`);
  assert.ok(terms.includes('roof repair'));
  const shared = ct.sharedTerms(docs, { minDocs: 2 }).map((t) => t.term);
  for (const bad of ['read', 'provides', 'click']) assert.ok(!shared.includes(bad), `${bad} in shared terms`);
});

test('BUG-038: Writing Assistant term list is clean', async () => {
  const vm = await getTool('seo/writing-assistant').handler(ctx({ keyword: 'roof repair', location: 2840 }, { req: { auth: owner, query: { draft: 'Roof repair in Richmond. We fix roof leaks fast.' }, method: 'POST' } }));
  const terms = (vm.tables || [])[0]?.rows?.map((r) => r.term) || [];
  assert.ok(terms.length, 'terms extracted');
  for (const bad of ['read more', 'more', 'now', 'provides', 'read']) assert.ok(!terms.includes(bad), `${bad} recommended`);
});

test('BUG-038: Optimizer scores a saved My Content draft and falls back to results 4-6 when the top 3 refuse', async () => {
  await q('INSERT INTO workspaces (id, name, slug, plan) VALUES (1, "T", "t", "internal")');
  const doc = await q('INSERT INTO content_docs (workspace_id, kind, title, body) VALUES (1, "draft", "Roof repair in Lexington", ?)', ['# Roof repair in Lexington\n\nWe handle roof repair and roof leak repair across Lexington. Shingle repair is same week.\n\n## Roof leak repair\n\nCall for an inspection.']);
  const orig = content.deps.fetchPage;
  const fetched = [];
  content.deps.fetchPage = async (url) => {
    fetched.push(url);
    if (/site[012]\.com/.test(url)) throw new Error('403');
    return { html: '<html><head><title>Roof repair</title></head><body><main><h1>Roof repair</h1><p>Roof repair and roof leak repair, shingle repair, flashing repair. Read more now.</p></main></body></html>', status: 200, bytes: 200, finalUrl: url };
  };
  try {
    const vm = await getTool('content/optimizer').handler(ctx({ keyword: 'roof repair', url: '', location: 2840 }, { req: { auth: owner, query: { doc: String(doc.insertId) }, method: 'POST' } }));
    assert.equal(vm.state, 'ok', vm.message);
    assert.ok(fetched.some((u) => /site3\.com/.test(u)), 'fell back past the top 3');
    const terms = vm.tables.find((t) => /Recommended terms/.test(t.title));
    assert.match(terms.title, /competitor pages/, 'terms came from fetched pages, not snippets');
    for (const r of terms.rows) assert.ok(!['read', 'more', 'now', 'read more'].includes(r.term), `${r.term} recommended`);
    const score = vm.kpis.find((k) => k.label === 'Content score');
    assert.notEqual(score.value, '—');
    assert.match(vm.source.name, /My Content draft #/);
  } finally { content.deps.fetchPage = orig; }
  const missing = await getTool('content/optimizer').handler(ctx({ keyword: 'roof repair', url: '' }, { req: { auth: owner, query: { doc: '999999' }, method: 'POST' } }));
  assert.equal(missing.state, 'empty');
  assert.match(missing.message, /not in this workspace/);
});
