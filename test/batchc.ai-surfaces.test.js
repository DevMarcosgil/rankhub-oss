// Batch C (2026-10-02 fix plan), $0 code parts only: Google AI Mode + ChatGPT-as-users-see-it engines (E57, E58)
// wired as opt-in DataForSEO engines that never join a default engine list; AI trust share on AI-Cited Media
// (E103); source opportunities / LLM gap on Competitor Research (E153, E166). DataForSEO is faked (deps.http);
// no live run was made, so the first paid run is still Marcos's call.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { q } = await import('../src/db.js');
await import('../src/tools/index.js');
const aiJob = await import('../src/jobs/ai_run.js');
const ai = await import('../src/tools/ai.js');
const { getTool } = await import('../src/tools/registry.js');
const { PLANS } = await import('../src/plans.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { aiJob.deps.http = undefined; const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-c", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874)', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: { id: pr.insertId, workspace_id: ws.insertId, name: 'Acme Roofing', domain: 'acmeroofing.example', location_code: 1017874 } };
}

// Shapes from the mirrored docs: serp/google/ai_mode/live/advanced (items[type=ai_overview].markdown + references)
// and ai_optimization/chat_gpt/llm_scraper/live/advanced (result.markdown + sources).
const AI_MODE = [{ keyword: 'best roofer richmond ky', type: 'ai_mode', items: [{ type: 'ai_overview', markdown: 'Top picks: **Acme Roofing** and Bluegrass Roofing. [1](https://www.google.com/search?q=x)', references: [{ type: 'ai_overview_reference', source: 'Yelp', domain: 'www.yelp.com', url: 'https://www.yelp.com/biz/Acme Roofing' }], items: [{ type: 'ai_overview_element', references: [{ domain: 'acmeroofing.example', url: 'https://acmeroofing.example/' }] }] }] }];
const SCRAPER = [{ keyword: 'best roofer richmond ky', model: 'gpt-5', markdown: 'Bluegrass Roofing is often recommended.', sources: [{ url: 'https://www.bbb.org/x', domain: 'bbb.org' }], search_results: [{ url: 'https://unused.example/' }], items: [] }];

test('opt-in engines: parsers read the documented shapes; never part of DEFAULT_ENGINE_KEYS', () => {
  assert.deepEqual(aiJob.DEFAULT_ENGINE_KEYS, ['chatgpt', 'gemini', 'perplexity', 'claude']);
  assert.ok(aiJob.ENGINES.ai_mode.optIn && aiJob.ENGINES.chatgpt_ui.optIn);
  const a = aiJob.parseAiModeResult(AI_MODE);
  assert.match(a.text, /Acme Roofing/);
  assert.deepEqual(a.cited.sort(), ['acmeroofing.example', 'yelp.com'], 'google.com links are not sources');
  const s = aiJob.parseScraperResult(SCRAPER);
  assert.equal(s.text, 'Bluegrass Roofing is often recommended.');
  assert.deepEqual(s.cited, ['bbb.org'], 'sources only, not every search result');
  const st = aiJob.engineStatus();
  assert.equal(st.ai_mode.via, 'DataForSEO');
  const qu = aiJob.quoteEngine('ai_mode');
  assert.equal(qu.per, 0.004, 'vendor price page 2026-10-17: AI Mode live $0.004 per task');
  assert.equal(aiJob.quoteEngine('chatgpt_ui').per, 0.004);
  assert.match(qu.basis, /estimate, not yet billed live/);
});

test('runOne sends AI Mode with the project location and the scraper as US; ai_run stores mentions', async () => {
  const s = await seed();
  const calls = [];
  aiJob.deps.http = async (endpoint, tasks) => {
    calls.push({ endpoint, task: tasks[0] });
    const result = endpoint.includes('ai_mode') ? AI_MODE : SCRAPER;
    return { status_code: 20000, cost: 0.004, tasks: [{ status_code: 20000, cost: 0.004, result }] };
  };
  const a = await aiJob.runOne({ engine: 'ai_mode', prompt: 'best roofer richmond ky', project: s.project, workspace: s.workspace });
  assert.equal(calls[0].endpoint, 'serp/google/ai_mode/live/advanced');
  assert.deepEqual(calls[0].task, { keyword: 'best roofer richmond ky', location_code: 1017874, language_code: 'en' });
  assert.equal(a.cost, 0.004);
  const b = await aiJob.runOne({ engine: 'chatgpt_ui', prompt: 'best roofer richmond ky', project: s.project, workspace: s.workspace });
  assert.equal(calls[1].endpoint, 'ai_optimization/chat_gpt/llm_scraper/live/advanced');
  assert.equal(calls[1].task.location_code, 2840);
  assert.equal(aiJob.detectMentions(a.text, { brand: s.project.name, domain: s.project.domain, cited: a.cited }).mentionsBrand, true);
  assert.equal(aiJob.detectMentions(b.text, { brand: s.project.name, domain: s.project.domain, cited: b.cited }).mentionsBrand, false);
});

test('local prompt sets and topic-search quotes keep using the four default engines only', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/tools/pr.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /quoteTopicSearch\(Object\.keys\(ENGINES\)\)/);
  assert.match(src, /quoteTopicSearch\(DEFAULT_ENGINE_KEYS\)/);
  const aiSrc = (await import('node:fs')).readFileSync(new URL('../src/tools/ai.js', import.meta.url), 'utf8');
  assert.match(aiSrc, /const lines = DEFAULT_ENGINE_KEYS\.filter\(\(k\) => st\[k\]\.ok\)/);
});

test('AI-Cited Media trust share and Competitor Research source opportunities are computed from stored runs ($0)', async () => {
  const s = await seed();
  const ins = (engine, prompt, brand, cited) => q('INSERT INTO ai_runs (project_id, engine, prompt, answer, mentions_brand, cited_domains) VALUES (?, ?, ?, "a", ?, ?)', [s.project.id, engine, prompt, brand, JSON.stringify(cited)]);
  await ins('chatgpt', 'best roofer richmond', 1, ['yelp.com', 'acmeroofing.example']);
  await ins('gemini', 'best roofer richmond', 0, ['yelp.com', 'bbb.org']);
  await ins('chatgpt', 'flat roof repair lexington', 0, ['yelp.com']);
  const noPaid = { call: async () => { throw new Error('no paid call'); }, isConfigured: () => true };
  const cm = await getTool('pr/ai-cited-media').handler({ workspace: s.workspace, project: s.project, plan: PLANS.internal, input: {}, req: { query: {} }, dfs: noPaid });
  const yelp = cm.tables[0].rows.find((r) => r.domain === 'yelp.com');
  assert.equal(yelp.trust, 60, '3 of 5 citations');
  assert.ok(cm.tables[0].columns.some((c) => c.key === 'trust'));
  const cr = await getTool('ai/competitor-research').handler({ workspace: s.workspace, project: s.project, plan: PLANS.internal, input: {}, req: { query: {} }, dfs: noPaid });
  const gap = cr.tables.find((t) => /Source opportunities/.test(t.title));
  assert.deepEqual(gap.rows.map((r) => [r.domain, r.gapAnswers, r.prompts]), [['yelp.com', 2, 2], ['bbb.org', 1, 1]]);
  assert.deepEqual(ai.sourceGapRows([{ mentions_brand: 1, cited: ['x.com'], prompt: 'p', engine: 'chatgpt' }], 'me.com'), []);
});
