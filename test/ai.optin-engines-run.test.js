// Opt-in AI engines (Google AI Mode, ChatGPT as users see it) can be queued from /ai/prompt-tracking: the Run form
// (/x/ai/run engines[]), the add-prompt form, and MCP run_tool ai/prompt-tracking (action=run, params.engines). Mocked
// DataForSEO transport and the vendor's documented fixtures only: no live call is ever made.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GEMINI_API_KEY;

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const aiJob = await import('../src/jobs/ai_run.js');
await import('../src/tools/ai.js');
const { getTool } = await import('../src/tools/registry.js');
const { PLANS } = await import('../src/plans.js');
const { buildApp } = await import('../src/app.js');
const fx = (n) => JSON.parse(fs.readFileSync(new URL(`./fixtures/dfs/${n}`, import.meta.url), 'utf8'));

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed(nPrompts = 8) {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-1", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874)', [ws.insertId]);
  for (let i = 1; i <= nPrompts; i++) await q('INSERT INTO ai_prompts (project_id, prompt, engines) VALUES (?, ?, ?)', [pr.insertId, `best roofer in richmond ky ${i}`, aiJob.DEFAULT_ENGINE_KEYS.join(',')]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
const ctx = (s, query = {}, method = 'GET') => ({ req: { query, method, auth: { kind: 'session', user: { role: 'owner' } } }, user: { id: 1, role: 'owner' }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { date: '90d', tab: '', run: false }, log: console });
const tool = () => getTool('ai/prompt-tracking');
const pl = (row) => (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload);
const llm = (text) => ({ status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: [{ model_name: 'm', items: [{ type: 'message', sections: [{ type: 'text', text, annotations: [] }] }] }] }] });
async function drain() { for (let i = 0; i < 30 && (await one('SELECT COUNT(*) AS n FROM jobs WHERE state IN ("queued","running")')).n > 0; i++) await tick(); }

test('pickEngines: unknown and parked engines are rejected, opt-in engines accepted, no key = not runnable', () => {
  assert.deepEqual(aiJob.pickEngines(['ai_mode', 'chatgpt_ui']).engines, ['ai_mode', 'chatgpt_ui']);
  assert.deepEqual(aiJob.pickEngines('ai_mode,chatgpt').engines, ['ai_mode', 'chatgpt'], 'comma string accepted');
  assert.deepEqual(aiJob.pickEngines(['bogus', '__proto__', 'constructor']).engines, [], 'only own keys of ENGINES');
  assert.deepEqual(aiJob.pickEngines(['bogus']).rejected, ['bogus']);
  const r = aiJob.pickEngines(['grok', 'ai_mode'], { runnable: true });
  assert.deepEqual(r.engines, ['ai_mode']);
  assert.deepEqual(r.rejected, ['grok'], 'Grok is parked: never runnable');
});

test('MCP/tool action=run with params.engines=[ai_mode]: queues ai_mode only, one call per active prompt, default engines never called', async () => {
  const s = await seed(8);
  const calls = [];
  aiJob.deps.http = async (endpoint, tasks) => { calls.push({ endpoint, task: tasks[0] }); return fx('serp-google-ai-mode.doc.json'); };
  const vm = await tool().handler(ctx(s, { action: 'run', confirm: '1', engines: ['ai_mode'] }, 'POST'));
  assert.match(vm.flash, /Queued job #\d+ on Google AI Mode/);
  const job = await one('SELECT payload FROM jobs WHERE type = "ai_run"');
  const payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
  assert.deepEqual(payload.engines, ['ai_mode']);
  await drain();
  assert.equal(calls.length, 8);
  assert.ok(calls.every((c) => c.endpoint === 'serp/google/ai_mode/live/advanced'), 'only the AI Mode endpoint');
  assert.ok(calls.every((c) => c.task.location_code === 1017874), 'AI Mode takes the project location');
  const rows = await q('SELECT engine, error FROM ai_runs');
  assert.equal(rows.length, 8);
  assert.ok(rows.every((r) => r.engine === 'ai_mode' && !r.error));
});

test('engines=[ai_mode, chatgpt_ui]: both opt-in lanes run, each against its own endpoint', async () => {
  const s = await seed(2);
  const calls = [];
  aiJob.deps.http = async (endpoint) => { calls.push(endpoint); return endpoint.includes('ai_mode') ? fx('serp-google-ai-mode.doc.json') : fx('chatgpt-llm-scraper.doc.json'); };
  await tool().handler(ctx(s, { action: 'run', confirm: '1', engines: ['ai_mode', 'chatgpt_ui'] }, 'POST'));
  await drain();
  assert.equal(calls.length, 4);
  assert.deepEqual([...new Set(calls)].sort(), ['ai_optimization/chat_gpt/llm_scraper/live/advanced', 'serp/google/ai_mode/live/advanced']);
  assert.deepEqual((await q('SELECT DISTINCT engine FROM ai_runs ORDER BY engine')).map((r) => r.engine), ['ai_mode', 'chatgpt_ui']);
});

test('default run (no engines) is unchanged: the four API engines, payload carries no engines override', async () => {
  const s = await seed(2);
  const calls = [];
  aiJob.deps.http = async (endpoint) => { calls.push(endpoint); return llm('Acme Roofing is a trusted roofer.'); };
  const vm = await tool().handler(ctx(s, { action: 'run', confirm: '1' }, 'POST'));
  assert.match(vm.flash, /Queued job/);
  const payload = pl(await one("SELECT payload FROM jobs"));
  assert.equal(payload.engines, undefined);
  await drain();
  assert.equal(calls.length, 8, '2 prompts x 4 engines');
  assert.ok(!calls.some((e) => e.includes('ai_mode') || e.includes('scraper')));
  assert.deepEqual((await q('SELECT DISTINCT engine FROM ai_runs ORDER BY engine')).map((r) => r.engine), ['chatgpt', 'claude', 'gemini', 'perplexity']);
});

test('unknown, parked and unconfirmed runs queue nothing', async () => {
  const s = await seed(3);
  let vm = await tool().handler(ctx(s, { action: 'run', confirm: '1', engines: ['grok'] }, 'POST'));
  assert.match(vm.flash, /Nothing was queued.*grok/);
  vm = await tool().handler(ctx(s, { action: 'run', confirm: '1', engines: ['ai_mode', 'bogus'] }, 'POST'));
  assert.match(vm.flash, /Nothing was queued.*bogus \(unknown engine\)/, 'one bad engine refuses the whole run');
  vm = await tool().handler(ctx(s, { action: 'run', engines: ['ai_mode'] }, 'POST'));
  assert.match(vm.flash, /confirm/i);
  vm = await tool().handler(ctx(s, { action: 'run', confirm: '1', engines: ['ai_mode'] }, 'GET'));
  assert.equal(vm.flash, undefined, 'a GET never queues');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 0);
});

test('dry-run quote reflects the selected engines: 8 prompts x ai_mode + chatgpt_ui', async () => {
  const s = await seed(8);
  const vm = await tool().handler(ctx(s, { engines: ['ai_mode', 'chatgpt_ui'] }));
  const qt = vm.extra.quote;
  assert.deepEqual(qt.lines.map((l) => [l.key, l.runs, l.per, l.total]), [['ai_mode', 8, 0.004, 0.032], ['chatgpt_ui', 8, 0.004, 0.032]]);
  assert.equal(qt.runs, 16);
  assert.equal(qt.total, 0.064);
  assert.deepEqual(vm.extra.selectedEngines, ['ai_mode', 'chatgpt_ui']);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 0, 'no job and no paid call on render');
  // no selection: the existing per-prompt quote, opt-in engines at 0 runs
  const def = await tool().handler(ctx(s));
  assert.equal(def.extra.quote.lines.find((l) => l.engine === 'Google AI Mode').runs, 0);
  assert.equal(def.extra.quote.lines.find((l) => l.engine === 'ChatGPT').runs, 8);
  const choices = Object.fromEntries(def.extra.runChoices.map((c) => [c.key, c.checked]));
  assert.deepEqual([choices.ai_mode, choices.chatgpt_ui, choices.chatgpt, 'grok' in choices], [false, false, true, false], 'opt-in unchecked by default, Grok not offered');
});

test('web: /x/ai/run engines[] queues the opt-in engine; /x/ai/prompts accepts opt-in engines and rejects Grok', async () => {
  let res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'oi@example.com', password: 'longenough123', name: 'Marcos', workspace: 'OI Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '2840' } });
  const project = await one('SELECT * FROM projects');
  const post = (url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie }, payload });
  await post('/x/ai/prompts', { project: project.id, prompts: 'best roofer richmond ky', engines: ['ai_mode', 'grok', 'bogus'] });
  assert.equal((await one('SELECT engines FROM ai_prompts')).engines, 'ai_mode', 'validated against ENGINES; Grok stays parked');
  await post('/x/ai/prompts', { project: project.id, prompts: 'flat roof repair lexington' });
  assert.equal((await one('SELECT engines FROM ai_prompts WHERE prompt = "flat roof repair lexington"')).engines, 'chatgpt,gemini,perplexity,claude');
  await post('/x/ai/run', { project: project.id, engines: ['chatgpt_ui'] });
  const job = await one('SELECT payload FROM jobs WHERE type = "ai_run"');
  assert.deepEqual(pl(job).engines, ['chatgpt_ui']);
  await post('/x/ai/run', { project: project.id, engines: ['grok'] });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "ai_run"')).n), 1, 'a Grok-only run queues nothing');
  const page = await app.inject({ method: 'GET', url: `/ai/prompt-tracking?project=${project.id}`, headers: { cookie } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="engines" value="ai_mode"/);
  assert.doesNotMatch(page.body, /value="grok"/);
});
