// r12 track 6, BQ-16: the Grok adapter is listed as 'not configured' and makes zero calls; the AI answer location is
// selectable per project (not fixed), reaches the DataForSEO task only for engines that accept it, and every stored
// answer keeps the location it was asked from.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GEMINI_API_KEY;

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { enqueue, tick } = await import('../src/jobs.js');
const aiJob = await import('../src/jobs/ai_run.js');
await import('../src/tools/ai.js');
const { getTool } = await import('../src/tools/registry.js');
const { PLANS } = await import('../src/plans.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-1", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874)', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
const llm = (text) => ({ status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ model_name: 'm', items: [{ type: 'message', sections: [{ type: 'text', text, annotations: [] }] }] }] }] });
const ctx = (s, query = {}, method = 'GET') => ({ req: { query, method, auth: { kind: 'session', user: { role: 'owner' } } }, user: { id: 1, role: 'owner' }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { date: '90d', tab: '', run: false }, log: console });

async function runAll(s) {
  await enqueue('ai_run', { key: `ai:${s.project.id}:${Date.now()}`, projectId: s.project.id }, { workspaceId: s.workspace.id });
  for (let i = 0; i < 6 && (await one('SELECT state FROM jobs ORDER BY id DESC LIMIT 1')).state !== 'done'; i++) await tick();
}

test('Grok: listed, not configured, never queued and never called', async () => {
  assert.equal(aiJob.ENGINES.grok.label, 'Grok');
  assert.ok(!aiJob.DEFAULT_ENGINE_KEYS.includes('grok'), 'never a default engine');
  const st = aiJob.engineStatus().grok;
  assert.equal(st.ok, false);
  assert.equal(st.state, 'not configured');
  assert.match(st.needs, /XAI_API_KEY/);
  assert.equal(aiJob.quoteEngine('grok'), null, 'no price, no run');
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw new Error('network'); };
  aiJob.deps.http = async () => { calls++; throw new Error('dfs'); };
  try { await assert.rejects(aiJob.runOne({ engine: 'grok', prompt: 'x', project: { id: 1 }, workspace: { id: 1 } }), /not configured/); } finally { globalThis.fetch = realFetch; }
  assert.equal(calls, 0);
  const s = await seed();
  await q('INSERT INTO ai_prompts (project_id, prompt, engines) VALUES (?, "best roofer richmond", "grok")', [s.project.id]);
  await runAll(s);
  assert.equal(calls, 0, 'a prompt asking only for Grok makes zero calls');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM ai_runs')).n), 0);
  await q('INSERT INTO ai_runs (project_id, engine, prompt, answer, mentions_brand, mentions_domain, cited_domains) VALUES (?, "chatgpt", "p", "a", 1, 0, "[]")', [s.project.id]);
  const vis = await getTool('ai/visibility').handler(ctx(s));
  const grokRow = vis.tables[0].rows.find((r) => r.engine === 'Grok');
  assert.ok(grokRow, 'Grok is in the per-engine table');
  assert.match(grokRow.status, /not configured/);
  const pt = await getTool('ai/prompt-tracking').handler(ctx(s));
  assert.ok(pt.extra.needsKeys.some((n) => n.engine === 'Grok' && /XAI_API_KEY/.test(n.needs)));
});

test('AI location: engine default first, then a chosen country + city reaches the tasks that accept it; stored rows keep theirs', async () => {
  const s = await seed();
  await q('INSERT INTO ai_prompts (project_id, prompt, engines) VALUES (?, "best roofer richmond", "chatgpt,perplexity,gemini")', [s.project.id]);
  const tasks = [];
  aiJob.deps.http = async (endpoint, t) => { tasks.push({ endpoint, task: t[0] }); return llm('Some roofer.'); };
  await runAll(s);
  assert.equal(tasks.length, 3);
  assert.ok(tasks.every((t) => t.task.web_search_country_iso_code === undefined), 'no location chosen: nothing sent');
  assert.ok((await q('SELECT location FROM ai_runs')).every((r) => r.location == null));

  // choose US + Lexington through the page (POST)
  let vm = await getTool('ai/prompt-tracking').handler(ctx(s, { action: 'set-location', country: 'US', city: 'Lexington' }, 'POST'));
  assert.match(vm.flash, /US, Lexington/);
  const locTable = vm.tables.find((t) => /AI answer location/.test(t.title));
  assert.equal(locTable.rows.find((r) => r.state === 'in use').label, 'United States, Lexington KY');
  // a GET with the same query changes nothing
  await getTool('ai/prompt-tracking').handler(ctx(s, { action: 'set-location', country: 'GB' }));
  assert.equal((await one('SELECT country_iso FROM ai_locations')).country_iso, 'US');
  tasks.length = 0;
  await q('DELETE FROM jobs');
  await runAll(s);
  const by = Object.fromEntries(tasks.map((t) => [t.endpoint.split('/')[1], t.task]));
  assert.equal(by.chat_gpt.web_search_country_iso_code, 'US');
  assert.equal(by.chat_gpt.web_search_city, 'Lexington');
  assert.equal(by.perplexity.web_search_country_iso_code, 'US');
  assert.equal(by.perplexity.web_search_city, undefined, 'Perplexity takes a country only');
  assert.equal(by.gemini.web_search_country_iso_code, undefined, 'Gemini takes no location');
  const stored = await q('SELECT engine, location FROM ai_runs WHERE location IS NOT NULL ORDER BY engine');
  assert.deepEqual(stored.map((r) => [r.engine, r.location]), [['chatgpt', 'US, Lexington'], ['perplexity', 'US']]);

  // a new location never rewrites stored answers; an unknown country is refused
  vm = await getTool('ai/prompt-tracking').handler(ctx(s, { action: 'set-location', country: 'GB', city: '' }, 'POST'));
  assert.equal((await one('SELECT country_iso FROM ai_locations')).country_iso, 'GB');
  assert.deepEqual((await q('SELECT location FROM ai_runs WHERE location IS NOT NULL ORDER BY engine')).map((r) => r.location), ['US, Lexington', 'US']);
  vm = await getTool('ai/prompt-tracking').handler(ctx(s, { action: 'set-location', country: 'ZZ' }, 'POST'));
  assert.match(vm.flash, /Pick a country/);
  assert.ok(vm.tables.some((t) => t.title === 'Stored answers by location'));
});
