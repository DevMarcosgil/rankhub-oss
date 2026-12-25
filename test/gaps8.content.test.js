// Lane 8, gaps 4-5: Topic Finder labels + title ideas, and Content Optimizer against up to 5 target keywords
// (exact phrases + where they fit, title/meta length, word-count target, Claude-gated meta/intro rewrite).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { config } = await import('../src/config.js');
await import('../src/tools/seo.js');
const content = await import('../src/tools/content.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t8", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "MGR", "acmeproperty.example", 1017874)', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
function fakeDfs(responder) {
  const calls = [];
  return { calls, call: async (endpoint, task) => { calls.push({ endpoint, task }); const r = await responder(endpoint, task); return { result: r.result ?? [], cost: r.cost ?? 0.003, cached: !!r.cached, fetchedAt: new Date(), task }; }, items: (res) => res?.result?.[0]?.items || [], isConfigured: () => true };
}
const ctx = (s, input = {}, query = {}, dfs = fakeDfs(() => ({ result: [] }))) => ({ req: { query, method: 'GET' }, user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { domain: s.project.domain, keyword: '', url: '', competitors: [], location: s.project.location_code, device: 'desktop', date: '30d', prompt: '', run: false, ...input }, dfs, log: { info() {}, error() {} } });

const idea = (keyword, volume, difficulty, intent) => ({ keyword, keyword_info: { search_volume: volume }, keyword_properties: { keyword_difficulty: difficulty }, search_intent_info: { main_intent: intent } });
const IDEAS = { result: [{ items: [
  idea('land for sale beattyville', 250, 10, 'transactional'), idea('land for sale beattyville ky cheap', 30, 20, 'transactional'), // land: 280, KD 15 -> low-hanging fruit
  idea('land for sale campton', 90, 25, 'transactional'), idea('land for sale campton ky', 40, 35, 'commercial'), // campton: 130, KD 30 -> niche domination
  idea('land for sale owner financing', 900, 45, 'commercial'), idea('land for sale owner financing ky', 100, 35, 'commercial'), // owner: 1000, KD 40 -> balanced growth
  idea('land for sale acres', 3000, 70, 'informational'), // acres: KD 70 -> competitive
] }], cost: 0.02 };

test('topicLabel thresholds and topicStats', () => {
  assert.equal(content.topicLabel(250, 29), 'low-hanging fruit');
  assert.equal(content.topicLabel(199, 39), 'niche domination');
  assert.equal(content.topicLabel(150, 45), 'balanced growth');
  assert.equal(content.topicLabel(5000, 30), 'balanced growth');
  assert.equal(content.topicLabel(5000, 51), 'competitive');
  assert.equal(content.topicLabel(5000, null), null);
  const st = content.topicStats([{ volume: 100, difficulty: 20, intent: 'commercial' }, { volume: 50, difficulty: null, intent: 'commercial' }, { volume: 10, difficulty: 40, intent: 'informational' }]);
  assert.deepEqual([st.volume, st.avgKd, st.kdCount], [160, 30, 2]);
  assert.equal(st.intentMix, 'commercial 67% · informational 33%');
  assert.match(content.TOPIC_LABEL_RULES, /low-hanging fruit = average KD < 30 and total volume >= 200/);
});

test('topic finder cards: volume, avg KD, intent mix, label, 5 template titles; Claude titles only on action=titles', async () => {
  const s = await seed();
  let vm = await getTool('content/topic-finder').handler(ctx(s, { run: true, keyword: 'land for sale' }, {}, fakeDfs(() => IDEAS)));
  const card = (head) => vm.extra.cards.find((c) => c.head === head);
  assert.equal(card('beattyville').label, 'low-hanging fruit');
  assert.equal(card('beattyville').volume, 280);
  assert.equal(card('beattyville').avgKd, 15);
  assert.equal(card('beattyville').intentMix, 'transactional 100%');
  assert.equal(card('campton').label, 'niche domination');
  assert.equal(card('owner').label, 'balanced growth');
  assert.equal(card('acres').label, 'competitive');
  assert.equal(card('owner').titles.length, 5);
  assert.match(card('owner').titleSource, /template/);
  assert.ok(card('owner').titles.every((t) => !/\d{4}/.test(t)), 'templates add no year or number');
  assert.equal(vm.extra.titleSource, 'template');
  assert.ok(vm.tables[0].columns.some((c) => c.key === 'label'));
  assert.match(vm.computed, /niche domination/);
  // action=titles without a key: note, still templates, no Claude call
  vm = await getTool('content/topic-finder').handler(ctx(s, { run: true, keyword: 'land for sale' }, { action: 'titles' }, fakeDfs(() => IDEAS)));
  assert.match(vm.extra.titleNote, /ANTHROPIC_API_KEY/);
  // with a key: one call for all cards, saved and re-read for free
  config.anthropicKey = 'k';
  const before = content.deps.claude;
  let calls = 0;
  try {
    content.deps.claude = async ({ user }) => { calls++; const topics = JSON.parse(user.slice(user.indexOf('Topics:\n') + 8)); return { text: JSON.stringify(Object.fromEntries(topics.map((t) => [t.topic, [1, 2, 3, 4, 5].map((n) => `${t.topic} title ${'abcde'[n - 1]}`)]))), model: 'claude-test', usage: {} }; };
    vm = await getTool('content/topic-finder').handler(ctx(s, { run: true, keyword: 'land for sale' }, { action: 'titles' }, fakeDfs(() => IDEAS)));
    assert.equal(calls, 1);
    assert.equal(vm.extra.titleSource, 'claude');
    assert.deepEqual(vm.extra.cards.find((c) => c.head === 'owner').titles, ['owner title a', 'owner title b', 'owner title c', 'owner title d', 'owner title e']);
    assert.ok(await one('SELECT id FROM lane8_notes WHERE kind = "topic_titles"'));
    vm = await getTool('content/topic-finder').handler(ctx(s, { run: true, keyword: 'land for sale' }, {}, fakeDfs(() => IDEAS)));
    assert.equal(calls, 1, 're-render reads the saved titles');
    assert.match(vm.extra.cards[0].titleSource, /Claude/);
  } finally { content.deps.claude = before; }
});

const SERP = { result: [{ items: [
  { type: 'organic', rank_group: 1, domain: 'a.com', url: 'https://a.com/1', title: 'Land for sale in Campton KY', description: 'Campton land and acreage.' },
  { type: 'organic', rank_group: 2, domain: 'b.com', url: 'https://b.com/2', title: 'Campton Kentucky land', description: 'Hunting land for sale.' },
  { type: 'organic', rank_group: 3, domain: 'c.com', url: 'https://c.com/3', title: 'Wolfe County land', description: 'Owner financing land.' },
] }], cost: 0.0027 };
const page = (title, meta, h, body) => `<html><head><title>${title}</title><meta name="description" content="${meta}"></head><body><main>${h}<p>${body}</p></main></body></html>`;

test('optimizer with target keywords: deduped list, one SERP call for the main keyword, exact-phrase table', async () => {
  const s = await seed();
  const before = content.deps.fetchPage;
  const words = (n) => Array.from({ length: n }, (_, i) => `acre${i % 7} land`).join(' ');
  try {
    content.deps.fetchPage = async (url) => {
      if (url.includes('Acme Property Group')) return { html: page('Campton KY land', 'Land in Campton.', '<h1>Land for sale in Campton KY</h1><h2>Hunting land</h2>', 'Land for sale in Campton KY with creek frontage. Hunting land too.'), finalUrl: url, bytes: 300 };
      return { html: page('x', 'y', '<h1>x</h1>', words(300)), finalUrl: url, bytes: 3000 };
    };
    const dfs = fakeDfs(() => SERP);
    const vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeproperty.example/campton/', keyword: 'land for sale in campton ky, hunting land, owner financing land, Hunting Land' }, {}, dfs));
    assert.equal(vm.state, 'ok');
    assert.equal(dfs.calls.length, 1, 'one SERP call, for the main keyword');
    assert.equal(dfs.calls[0].task.keyword, 'land for sale in campton ky');
    const phrases = vm.tables.find((t) => t.title.startsWith('Target keywords (3 of max 5)'));
    assert.ok(phrases, 'deduped to 3 targets');
    const byP = Object.fromEntries(phrases.rows.map((r) => [r.phrase, r]));
    assert.equal(byP['land for sale in campton ky'].status, 'present');
    assert.equal(byP['hunting land'].h2, 'yes');
    assert.equal(byP['owner financing land'].status, 'missing');
  } finally { content.deps.fetchPage = before; }
});

test('optimizer target details: fit slot, length rows, score check, rewrite with and without Claude', async () => {
  const s = await seed();
  const before = content.deps.fetchPage;
  const beforeClaude = content.deps.claude;
  const words = (n) => Array.from({ length: n }, (_, i) => `acre${i % 7} land`).join(' ');
  try {
    content.deps.fetchPage = async (url) => {
      if (url.includes('Acme Property Group')) return { html: page('Campton KY land', 'Land in Campton.', '<h1>Land for sale in Campton KY</h1><h2>Hunting land</h2>', 'Land for sale in Campton KY with creek frontage. Hunting land too.'), finalUrl: url, bytes: 300 };
      return { html: page('x', 'y', '<h1>x</h1>', words(300)), finalUrl: url, bytes: 3000 };
    };
    const kwList = 'land for sale in campton ky, hunting land, owner financing land';
    let vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeproperty.example/campton/', keyword: kwList }, {}, fakeDfs(() => SERP)));
    const phrases = vm.tables.find((t) => t.title.startsWith('Target keywords'));
    const own = phrases.rows.find((r) => r.phrase === 'owner financing land');
    assert.equal(own.status, 'missing');
    assert.equal(own.fit, 'title', '"Campton KY land" + " | " + phrase stays within 60 characters');
    const len = vm.tables.find((t) => t.title === 'Title, meta and length');
    assert.equal(len.rows[0].verdict, 'short (under 30)');
    assert.equal(len.rows[1].verdict, 'short (under 120)');
    assert.equal(len.rows[2].target, 'about 600 words');
    assert.match(len.note, /median word count of the 3 competitor page/);
    const breakdown = vm.tables.find((t) => t.title === 'Content score breakdown');
    const tp = breakdown.rows.find((r) => r.check === 'Target keyword phrases (exact)');
    assert.equal(tp.max, 10);
    assert.equal(tp.earned, 6.7, '2 of 3 phrases on the page');
    assert.match(vm.tables.find((t) => t.title.startsWith('Improvements')).rows.map((r) => r.fix).join(' '), /owner financing land/);
    assert.equal(vm.actions, undefined, 'no rewrite button without a key');
    assert.match(vm.tables.find((t) => t.title.startsWith('Meta and intro rewrite')).note, /ANTHROPIC_API_KEY/);
    // rewrite=1 without a key: still no call
    vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeproperty.example/campton/', keyword: kwList }, { rewrite: '1' }, fakeDfs(() => SERP)));
    assert.match(vm.tables.find((t) => t.title.startsWith('Meta and intro rewrite')).note, /needs ANTHROPIC_API_KEY/);
    // with a key: button first, then one call on rewrite=1
    config.anthropicKey = 'k';
    let calls = 0;
    content.deps.claude = async ({ user }) => { calls++; assert.match(user, /owner financing land/); return { text: 'TITLE: Land for Sale in Campton KY | Owner Financing Land\nMETA: Land for sale in Campton KY, including hunting land with creek frontage. Ask about owner financing land options on this page today.\nINTRO: Land for sale in Campton KY with creek frontage, including hunting land.', model: 'claude-test', usage: {} }; };
    vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeproperty.example/campton/', keyword: kwList }, {}, fakeDfs(() => SERP)));
    assert.equal(calls, 0);
    assert.match(vm.actions[0].href, /rewrite=1/);
    vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeproperty.example/campton/', keyword: kwList }, { rewrite: '1' }, fakeDfs(() => SERP)));
    assert.equal(calls, 1);
    const rw = vm.tables.find((t) => t.title.startsWith('Meta and intro rewrite'));
    assert.equal(rw.rows.length, 3);
    assert.match(rw.rows[1].suggested, /owner financing land/);
    assert.equal(vm.actions, undefined);
    // a single keyword keeps the old score (no target check)
    config.anthropicKey = '';
    vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeproperty.example/campton/', keyword: 'hunting land' }, {}, fakeDfs(() => SERP)));
    assert.ok(!vm.tables.find((t) => t.title === 'Content score breakdown').rows.some((r) => r.check === 'Target keyword phrases (exact)'));
  } finally { content.deps.fetchPage = before; content.deps.claude = beforeClaude; }
});
