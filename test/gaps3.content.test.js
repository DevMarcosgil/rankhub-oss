// Gap lane 3, Content: G201 topic headlines, G202 brief structure, G203 secondary keywords, G204 fetch retry,
// G207 title/meta extraction, G215 content score, G46 versions + Writing Assistant drafts, G206 Smart Writer.
// Fake DataForSEO and injected Claude/fetch only; no live paid call.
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
await import('../src/tools/seo.js'); // the Writing Assistant base handler; content.js wraps it
const content = await import('../src/tools/content.js');

const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
before(() => { if (!ok) throw new Error('test DB unavailable'); });
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });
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

function ctx(s, input = {}, query = {}, dfs = fakeDfs(() => ({ result: [] })), method = 'GET') {
  return { req: { query, method, auth: { user: { ui_mode: 'advanced' } } }, // price text is for Advanced mode, owners and API callers
    user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { domain: s.project.domain, keyword: '', url: '', competitors: [], location: s.project.location_code, device: 'desktop', date: '30d', prompt: '', run: false, ...input }, dfs, log: { info() {}, error() {} } };
}

const SERP = { result: [{ items: [
  { type: 'organic', rank_group: 1, domain: 'a.com', url: 'https://a.com/1', title: 'Roof repair Lexington KY: costs', description: 'Flat roof repair and shingle roof repair costs in Lexington.' },
  { type: 'organic', rank_group: 2, domain: 'b.com', url: 'https://b.com/2', title: 'Emergency roof repair Lexington', description: 'Leak repair, flat roof repair, storm damage.' },
  { type: 'organic', rank_group: 3, domain: 'c.com', url: 'https://c.com/3', title: 'Roof repair contractors near Lexington', description: 'Compare roof repair quotes; flat roof repair specialists.' },
  { type: 'people_also_ask', items: [{ type: 'people_also_ask_element', title: 'How much does roof repair cost in Kentucky?' }] },
  { type: 'related_searches', items: ['roof repair near me'] },
] }], cost: 0.0027 };

const page = (title, body, h = '') => `<html><head><title>${title}</title><meta name="description" content="Roof repair in Lexington."></head><body><main>${h}<p>${body}</p></main></body></html>`;

// ---------- G215 pure ----------
test('contentScore: AI-SEO checks, groups, rescaling when an input is missing', () => {
  const good = content.contentScore({
    text: 'Roof repair in Lexington costs depend on the damage. We fix leaks fast. ' + 'Our crew checks flashing and shingles. '.repeat(10),
    headings: [{ level: 1, text: 'Roof repair Lexington' }, { level: 2, text: 'How much does roof repair cost in Kentucky?' }],
    keyword: 'roof repair', coveragePct: 80, placement: [{ ok: true }, { ok: true }, { ok: true }, { ok: false }, { ok: true }], targetWords: 100,
    paa: ['How much does roof repair cost in Kentucky?'],
  });
  const ai = good.checks.filter((c) => c.group === 'AI SEO');
  assert.deepEqual(ai.map((c) => c.earned), [10, 10, 10]);
  assert.ok(good.score >= 80 && good.score <= 100, `score ${good.score}`);
  assert.equal(good.groups['AI SEO'].earned, 30);
  const bare = content.contentScore({ text: 'We are a family business. Call us today for a free visit to your home and more.', headings: [{ level: 1, text: 'Welcome' }], keyword: 'roof repair', coveragePct: null, placement: [{ ok: false }, { ok: false }], targetWords: null, paa: [] });
  assert.equal(bare.available, 15 + 20 + 10 + 10, 'coverage, length and PAA checks left out');
  assert.ok(bare.score < 40, `bare score ${bare.score}`);
  const groups = bare.improvements.map((i) => i.group);
  assert.equal(groups[0], 'AI SEO', 'AI SEO improvements first');
  assert.ok(groups.includes('SEO'));
  assert.ok(bare.improvements.some((i) => /question/i.test(i.fix)));
  assert.equal(content.isQuestionHeading('Why do roofs leak'), true);
  assert.equal(content.isQuestionHeading('Roof repair'), false);
  assert.match(content.SCORE_FORMULA, /AI SEO 30/);
});

// ---------- G204 + G215 handler ----------
test('optimizer: blocked competitor page is retried with a browser agent; score, benchmark and grouped improvements', async () => {
  const s = await seed();
  const seen = [];
  const before = content.deps.fetchPage;
  try {
    content.deps.fetchPage = async (url, opts) => {
      seen.push(`${url}${opts?.browser ? ' (browser)' : ''}`);
      if (url.includes('Acme Roofing')) return { html: page('Roof repair Lexington', 'Roof repair in Lexington by a local crew. Flat roof repair and leak repair.', '<h1>Roof repair</h1>'), finalUrl: url, bytes: 100 };
      if (url === 'https://a.com/1' && !opts?.browser) throw new Error('HTTP 403');
      return { html: page('Roof', 'flat roof repair leak flashing membrane storm damage roof repair quotes', '<h2>How much does roof repair cost?</h2>'), finalUrl: url, bytes: 100 };
    };
    const vm = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeroofing.example/roof-repair', keyword: 'roof repair' }, {}, fakeDfs(() => SERP)));
    assert.equal(vm.state, 'ok');
    assert.ok(seen.includes('https://a.com/1 (browser)'), seen.join(', '));
    const fetched = vm.tables.find((t) => t.title === 'Competitor pages fetched');
    assert.match(fetched.rows[0].status, /browser agent/);
    assert.match(vm.message, /refused the RankHub agent/);
    assert.equal(vm.kpis[0].label, 'Content score');
    assert.ok(Number.isInteger(vm.kpis[0].value) && vm.kpis[0].value >= 0 && vm.kpis[0].value <= 100);
    assert.match(vm.kpis[0].sub, /benchmark \d+/);
    const imp = vm.tables.find((t) => t.title.startsWith('Improvements'));
    assert.ok(imp.rows.length > 0);
    assert.ok(imp.rows.every((r) => ['AI SEO', 'SEO', 'Readability'].includes(r.group)));
    assert.ok(vm.tables.find((t) => t.title === 'Content score breakdown').rows.length >= 6);
    assert.match(vm.computed, /Content score \(0-100\)/);
    // Everything blocked: snippets fallback, and the page says so.
    content.deps.fetchPage = async (url) => { if (url.includes('Acme Roofing')) return { html: page('x', 'x'), finalUrl: url, bytes: 1 }; throw new Error('HTTP 403'); };
    const fb = await getTool('content/optimizer').handler(ctx(s, { run: true, url: 'https://acmeroofing.example/x', keyword: 'roof repair' }, {}, fakeDfs(() => SERP)));
    assert.match(fb.message, /could not be fetched even with a browser user agent/);
    assert.match(fb.message, /SERP snippets/);
    assert.match(fb.kpis[0].sub, /no competitor benchmark/);
  } finally { content.deps.fetchPage = before; }
});

// ---------- G201 ----------
test('topic-finder: headlines are priced first and fetched only on action=headlines (one SERP per card)', async () => {
  const s = await seed();
  const labs = { result: [{ items: [
    { keyword: 'roof repair cost', keyword_info: { search_volume: 500 }, keyword_properties: {}, search_intent_info: {} },
    { keyword: 'emergency roof repair', keyword_info: { search_volume: 300 }, keyword_properties: {}, search_intent_info: {} },
    { keyword: 'how to repair roof leak', keyword_info: { search_volume: 100 }, keyword_properties: {}, search_intent_info: {} },
  ] }], cost: 0.0101 };
  const dfs = fakeDfs((endpoint) => (endpoint.startsWith('dataforseo_labs') ? labs : SERP));
  const vm = await getTool('content/topic-finder').handler(ctx(s, { run: true, keyword: 'roof repair' }, {}, dfs));
  assert.equal(dfs.calls.length, 1, 'no SERP call on a plain run');
  const n = vm.extra.cards.length;
  assert.ok(n >= 2);
  assert.equal(vm.extra.headlinePrice.uncached, n);
  assert.equal(vm.extra.headlinePrice.usd, Math.round(n * 0.003 * 1000) / 1000);
  assert.match(vm.extra.headlineHref, /action=headlines/);
  const dfs2 = fakeDfs((endpoint) => (endpoint.startsWith('dataforseo_labs') ? labs : SERP));
  const run = await getTool('content/topic-finder').handler(ctx(s, { run: true, keyword: 'roof repair' }, { action: 'headlines' }, dfs2));
  assert.equal(dfs2.calls.filter((c) => c.endpoint.startsWith('serp/')).length, n);
  assert.deepEqual(dfs2.calls.filter((c) => c.endpoint.startsWith('serp/')).map((c) => c.task.keyword).sort(), run.extra.cards.map((c) => c.top).sort());
  assert.equal(run.extra.cards[0].headlines.length, 3);
  assert.equal(run.extra.cards[0].paa[0], 'How much does roof repair cost in Kentucky?');
  assert.ok(run.source.cost > 0.0101);
});

// ---------- G202 / G203 / G207 + URL prefill ----------
test('brief-generator: competitor H1-H3 structure, secondary keywords on request, title/meta extracted, URL prefill', async () => {
  const s = await seed();
  const before = content.deps.fetchPage;
  try {
    content.deps.fetchPage = async (url) => {
      if (url === 'https://b.com/2') throw new Error('HTTP 503');
      if (url.includes('Acme Roofing')) return { html: page('Flat Roof Repair | Acme Roofing', 'x', '<h1>Flat Roof Repair in Lexington</h1>'), finalUrl: url, bytes: 10 };
      return { html: page('T', 'body', `<h1>Roof repair guide ${url.slice(-1)}</h1><h2>Costs</h2><h3>Flat roofs</h3>`), finalUrl: url, bytes: 10 };
    };
    // URL prefill: no keyword, no paid call.
    const dfs0 = fakeDfs(() => SERP);
    const pre = await getTool('content/brief-generator').handler(ctx(s, { url: 'https://acmeroofing.example/flat-roof-repair' }, {}, dfs0));
    assert.equal(dfs0.calls.length, 0);
    assert.equal(pre.extra.prefill.keyword, 'flat roof repair in lexington');
    assert.match(pre.message, /Suggested keyword/);
    // Run without kw=1: SERP only; structure for the default picks (top 5 -> the 3 results).
    const dfs = fakeDfs((endpoint) => (endpoint.startsWith('dataforseo_labs') ? { result: [{ items: [
      { keyword: 'roof repair lexington ky', keyword_info: { search_volume: 140, cpc: 9.1 }, keyword_properties: { keyword_difficulty: 22 }, search_intent_info: { main_intent: 'commercial' } },
      { keyword: 'roof repair lexington cost', keyword_info: { search_volume: 40 }, keyword_properties: { keyword_difficulty: 10 }, search_intent_info: { main_intent: 'transactional' } },
    ] }], cost: 0.02 } : SERP));
    const raw = await getTool('content/brief-generator').handler(ctx(s, { run: true, keyword: 'roof repair lexington' }, {}, dfs));
    assert.equal(dfs.calls.length, 1, 'no Labs call until requested');
    const st = raw.tables.find((t) => t.title.startsWith('Structure'));
    assert.match(st.title, /2 of 3 read/);
    assert.ok(st.rows.some((r) => r.level === 'H2' && /Costs/.test(r.heading)));
    assert.ok(st.rows.some((r) => /fetch failed: HTTP 503; browser retry: HTTP 503/.test(r.heading)));
    assert.match(raw.tables.find((t) => t.title === 'Secondary keywords').note, /\$0.02/);
    assert.equal(raw.tables[1].rows[0].q, 'How much does roof repair cost in Kentucky?', 'existing table order kept');
    // Pick only #3, ask for secondary keywords; Claude writes the outline.
    config.anthropicKey = 'k';
    let prompt;
    content.deps.claude = async (a) => { prompt = a.user; return { text: '## Recommended title\nRoof Repair in Lexington KY: Costs and Options\n\n**Meta description:** Compare roof repair options in Lexington, from leaks to flat roofs.\n\n## Outline', usage: { input: 1, output: 1 }, model: 'm' }; };
    const dfs2 = fakeDfs((endpoint) => (endpoint.startsWith('dataforseo_labs') ? { result: [{ items: [{ keyword: 'roof repair lexington ky', keyword_info: { search_volume: 140 }, keyword_properties: { keyword_difficulty: 22 }, search_intent_info: { main_intent: 'commercial' } }] }], cost: 0.02 } : SERP));
    const vm = await getTool('content/brief-generator').handler(ctx(s, { run: true, keyword: 'roof repair lexington' }, { pick: '3', kw: '1' }, dfs2));
    assert.equal(dfs2.calls.length, 2);
    const sec = vm.tables.find((t) => t.title === 'Secondary keywords');
    assert.deepEqual([sec.rows[0].keyword, sec.rows[0].intent, sec.rows[0].volume, sec.rows[0].difficulty], ['roof repair lexington ky', 'commercial', 140, 22]);
    assert.match(prompt, /Competitor structure \(H1-H3\):\n#3 c\.com/);
    assert.doesNotMatch(prompt, /#1 a\.com:/);
    assert.match(prompt, /Secondary keywords \(Labs\):\nroof repair lexington ky \(commercial/);
    const meta = pj((await one('SELECT meta FROM content_docs')).meta);
    assert.equal(meta.seo_title, 'Roof Repair in Lexington KY: Costs and Options');
    assert.equal(meta.meta_description, 'Compare roof repair options in Lexington, from leaks to flat roofs.');
    assert.equal(vm.extra.editable, true);
    // step=structure skips Claude.
    let called = false;
    content.deps.claude = async () => { called = true; return { text: 'x', usage: {}, model: 'm' }; };
    const stOnly = await getTool('content/brief-generator').handler(ctx(s, { run: true, keyword: 'roof repair lexington' }, { step: 'structure' }, fakeDfs(() => SERP)));
    assert.equal(called, false);
    assert.equal(stOnly.extra.doc, null);
  } finally { content.deps.fetchPage = before; }
});

test('extractTitleMeta and suggestKeyword', () => {
  assert.deepEqual(content.extractTitleMeta('Recommended title: "Flat Roof Repair Guide" (22 chars)\nMeta description: Fix it right.'), { title: 'Flat Roof Repair Guide', meta: 'Fix it right.' });
  assert.deepEqual(content.extractTitleMeta('no such lines'), { title: '', meta: '' });
  assert.equal(content.suggestKeyword({ title: 'Roof Replacement | Acme Roofing', headings: [] }), 'roof replacement');
});

// ---------- G46 ----------
test('my-content: each save keeps the previous text as a version; restore brings an old one back', async () => {
  const s = await seed();
  const d = await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body) VALUES (?, ?, "brief", "Brief", "first text")', [s.workspace.id, s.project.id]);
  const save = (body, extra = {}) => getTool('content/my-content').handler(ctx(s, {}, { action: 'save', doc_id: String(d.insertId), body, ...extra }, undefined, 'POST'));
  await save('second text', { seo_title: 'A title', meta_description: 'A meta description.' });
  const vm = await save('third text');
  assert.equal(vm.extra.versions.length, 2);
  assert.equal(vm.tables[1].rows.length, 2);
  const meta = pj((await one('SELECT meta FROM content_docs WHERE id = ?', [d.insertId])).meta);
  assert.equal(meta.seo_title, 'A title');
  const oldest = await one('SELECT id, body FROM content_doc_versions ORDER BY id LIMIT 1');
  assert.equal(oldest.body, 'first text');
  const view = await getTool('content/my-content').handler(ctx(s, {}, { doc: String(d.insertId), version: String(oldest.id) }));
  assert.equal(view.extra.viewVersion.body, 'first text');
  const r = await getTool('content/my-content').handler(ctx(s, {}, { action: 'restore', doc_id: String(d.insertId), version: String(oldest.id) }, undefined, 'POST'));
  assert.match(r.flash, /Restored version/);
  assert.equal((await one('SELECT body FROM content_docs WHERE id = ?', [d.insertId])).body, 'first text');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM content_doc_versions')).n), 3, 'restore versions the text it replaced');
});

// ---------- G46 + G206 Writing Assistant ----------
test('writing assistant: save draft + versions, open without a paid call, Smart Writer gated on the key', async () => {
  const s = await seed();
  const wa = getTool('seo/writing-assistant').handler;
  const dfs = fakeDfs(() => SERP);
  const draft = 'Roof repair in Lexington starts with a careful inspection of the shingles and flashing. We explain what we find before any work.';
  const saved = await wa(ctx(s, { keyword: 'roof repair', run: true }, { draft, wa_action: 'save', wa_title: 'Lexington page' }, dfs, 'POST'));
  assert.match(saved.flash, /Saved as draft #\d+/);
  const docId = saved.extra.wa.doc.id;
  assert.equal((await one('SELECT kind, title FROM content_docs WHERE id = ?', [docId])).kind, 'writing');
  assert.equal(dfs.calls.length, 0, 'saving alone spends nothing when the SERP is not cached');
  const again = await wa(ctx(s, { keyword: 'roof repair', run: true }, { draft: `${draft} Call for a visit.`, wa_action: 'save', wa_doc: String(docId) }, dfs, 'POST'));
  assert.equal(again.extra.wa.versions.length, 1);
  assert.equal(again.extra.wa.drafts.length, 1);
  // Open: loads the text, no Run -> no SERP call.
  const opened = await wa(ctx(s, { keyword: 'roof repair' }, { wa_doc: String(docId) }, dfs));
  assert.match(opened.extra.draft, /Call for a visit\./);
  assert.match(opened.message, /Press Run/);
  assert.equal(dfs.calls.length, 0);
  const v = await one('SELECT id FROM content_doc_versions WHERE doc_id = ?', [docId]);
  const oldV = await wa(ctx(s, { keyword: 'roof repair' }, { wa_doc: String(docId), wa_version: String(v.id) }, dfs));
  assert.doesNotMatch(oldV.extra.draft, /Call for a visit/);
  // Run scores it (one SERP call).
  const scored = await wa(ctx(s, { keyword: 'roof repair', run: true }, { draft, wa_action: 'score' }, dfs, 'POST'));
  assert.equal(dfs.calls.length, 1);
  assert.equal(scored.state, 'ok');
  // Smart Writer: needs the key.
  const sel = 'Roof repair in Lexington starts with a careful inspection of the shingles and flashing.';
  const nk = await wa(ctx(s, { keyword: 'roof repair', run: true }, { draft, wa_action: 'rephrase', wa_selection: sel }, dfs, 'POST'));
  assert.equal(nk.extra.wa.smart.needs.envVar, 'ANTHROPIC_API_KEY');
  config.anthropicKey = 'k';
  let args;
  content.deps.claude = async (a) => { args = a; return { text: 'Every Lexington roof repair begins with a close look at shingles and flashing.', usage: { input: 50, output: 15 }, model: 'm' }; };
  const ok2 = await wa(ctx(s, { keyword: 'roof repair', run: true }, { draft, wa_action: 'rephrase', wa_selection: sel }, dfs, 'POST'));
  assert.match(ok2.extra.wa.smart.text, /close look/);
  assert.match(args.user, /Passage:\nRoof repair in Lexington/);
  assert.match(args.system, /add nothing new/);
  const short = await wa(ctx(s, { keyword: 'roof repair', run: true }, { draft, wa_action: 'compose', wa_selection: 'Roof' }, dfs, 'POST'));
  assert.match(short.extra.wa.smart.error, /at least 3 words/);
});
