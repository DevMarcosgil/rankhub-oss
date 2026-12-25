import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { enqueue, tick } = await import('../src/jobs.js');
const aiJob = await import('../src/jobs/ai_run.js');
const ai = await import('../src/tools/ai.js');
const { getTool } = await import('../src/tools/registry.js');
const { PLANS } = await import('../src/plans.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-1", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874)', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: { id: pr.insertId, name: 'Acme Roofing', domain: 'acmeroofing.example', location_code: 1017874 } };
}

// Shape copied from the DataForSEO chat_gpt llm_responses live doc (items[].sections[].annotations).
function llmResponse(text, urls = [], cost = 0.021) {
  return { status_code: 20000, status_message: 'Ok.', cost, tasks: [{ status_code: 20000, cost, result: [{ model_name: 'gpt-4.1-mini-2025-04-14', input_tokens: 10, output_tokens: 20, web_search: true, money_spent: 0.001, items: [{ type: 'message', sections: [{ type: 'text', text, annotations: urls.map((u) => ({ title: u, url: u, start_index: 0, end_index: 1, text: '' })) }] }] }] }] };
}

test('parseLlmResult + detectMentions read the documented shape', () => {
  const r = llmResponse('Acme Roofing is a reliable, licensed roofer in Richmond KY. See https://acmeroofing.example/services', ['https://www.yelp.com/biz/x']);
  const parsed = aiJob.parseLlmResult(r.tasks[0].result);
  assert.match(parsed.text, /reliable/);
  assert.deepEqual(parsed.cited.sort(), ['acmeroofing.example', 'yelp.com']);
  const m = aiJob.detectMentions(parsed.text, { brand: 'Acme Roofing', domain: 'acmeroofing.example', cited: parsed.cited });
  assert.equal(m.mentionsBrand, true);
  assert.equal(m.mentionsDomain, true);
  const none = aiJob.detectMentions('Some other roofer is best.', { brand: 'Acme Roofing', domain: 'acmeroofing.example' });
  assert.equal(none.mentionsBrand, false);
  assert.equal(none.mentionsDomain, false);
  // fixture that must FAIL detection: brand as a substring of another word is not a mention
  assert.equal(aiJob.detectMentions('xcentral roof repairx', { brand: 'Acme Roofing', domain: 'a.com' }).mentionsBrand, false);
});

test('ai_run job: one call per prompt x engine, rows stored, visibility/perception/narrative read them', async () => {
  const { workspace, project } = await seed();
  await q('INSERT INTO ai_prompts (project_id, prompt, engines) VALUES (?, "best roofer in richmond ky", "chatgpt,perplexity"), (?, "who repairs flat roofs in lexington", "chatgpt")', [project.id, project.id]);
  const calls = [];
  aiJob.deps.http = async (endpoint, tasks) => {
    calls.push({ endpoint, task: tasks[0] });
    assert.equal(tasks.length, 1);
    assert.ok(tasks[0].user_prompt && tasks[0].model_name, 'documented body fields');
    if (tasks[0].user_prompt.includes('flat')) return llmResponse('Try Acme Roofing or Bob\'s Roofs. Source: https://acmeroofing.com', ['https://acmeroofing.com/about']);
    return llmResponse('Acme Roofing is a trusted, professional roofer. https://acmeroofing.example', ['https://www.bbb.org/x', 'https://acmeroofing.example/']);
  };
  await enqueue('ai_run', { key: `ai:${project.id}`, projectId: project.id }, { workspaceId: workspace.id });
  let s = await tick();
  for (let i = 0; i < 5 && (await one('SELECT state FROM jobs')).state !== 'done'; i++) s = await tick();
  const job = await one('SELECT state, result FROM jobs');
  assert.equal(job.state, 'done', JSON.stringify(job));
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.task.system_message.includes('No profanity')), 'brand rule in every prompt');
  assert.ok(calls.some((c) => c.endpoint.includes('chat_gpt')) && calls.some((c) => c.endpoint.includes('perplexity')));
  const rows = await q('SELECT engine, mentions_brand, mentions_domain, cited_domains, cost FROM ai_runs ORDER BY id');
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((r) => r.mentions_brand).length, 2);
  assert.equal(Number(rows[0].cost), 0.021);
  const ledger = await one('SELECT COUNT(*) AS n, SUM(cost_usd) AS c FROM usage_ledger');
  assert.equal(Number(ledger.n), 3);

  const ctx = { workspace, project, plan: PLANS.internal, input: { date: '90d' }, req: { query: {} } };
  const vis = await getTool('ai/visibility').handler(ctx);
  assert.equal(vis.state, 'ok');
  assert.equal(vis.kpis[0].value, '66.7%');
  const chat = vis.tables[0].rows.find((r) => r.engine === 'ChatGPT');
  assert.equal(chat.runs, 2);
  assert.equal(chat.brand, 50);

  const per = await getTool('ai/perception').handler(ctx);
  assert.equal(per.state, 'ok');
  assert.ok(per.tables[0].rows.some((r) => r.word === 'trusted' && r.tone === 'positive'));
  assert.equal(per.kpis[0].value, 100);

  const nar = await getTool('ai/narrative-drivers').handler(ctx);
  assert.equal(nar.state, 'ok');
  assert.equal(nar.tables[0].rows[0].domain === 'bbb.org' || nar.tables[0].rows[0].domain === 'acmeroofing.example', true);
  assert.ok(nar.tables[1].rows.some((r) => r.domain === 'acmeroofing.com'));

  const qs = await getTool('ai/questions').handler(ctx);
  assert.equal(qs.state, 'ok');
  assert.equal(qs.tables[0].rows.length, 2); // "who repairs..." and "best roofer..." are both question-shaped
  assert.equal(qs.tables[0].rows.find((r) => r.prompt.startsWith('who')).status, 'missing');
  const comp = await getTool('ai/competitor-research').handler(ctx);
  assert.equal(comp.state, 'ok');
  assert.ok(comp.tables[0].rows.some((r) => r.domain === 'acmeroofing.com'));
  aiJob.deps.http = undefined;
});

test('ai/visibility is empty without runs; engines without a key are reported as needs', async () => {
  const { workspace, project } = await seed();
  const vm = await getTool('ai/visibility').handler({ workspace, project, plan: PLANS.internal, input: {}, req: { query: {} } });
  assert.equal(vm.state, 'empty');
  assert.match(vm.actions[0].href, /prompt-tracking/);
  const st = aiJob.engineStatus();
  assert.equal(st.chatgpt.ok, true);
  const pt = await getTool('ai/prompt-tracking').handler({ workspace, project, plan: PLANS.internal, input: {}, req: { query: {} } });
  assert.equal(pt.state, 'empty');
  assert.equal(pt.view, 'ai-prompt-tracking');
});

test('ai/prompt-research needs run, then reads ai_search_volume from the documented shape', async () => {
  const { workspace, project } = await seed();
  const resp = { status_code: 20000, cost: 0.01, tasks: [{ status_code: 20000, cost: 0.01, result: [{ location_code: 2840, language_code: 'en', items_count: 1, items: [{ keyword: 'roof repair', ai_search_volume: 1200, ai_monthly_searches: [{ year: 2026, month: 8, ai_search_volume: 1200 }, { year: 2026, month: 7, ai_search_volume: 900 }] }] }] }] };
  const { call, items } = await import('../src/data/dataforseo.js');
  const dfs = { call: (e, t, o) => call(e, t, { workspaceId: workspace.id, plan: PLANS.internal, http: async () => resp, ...o }), items, isConfigured: () => true };
  let vm = await getTool('ai/prompt-research').handler({ workspace, project, plan: PLANS.internal, input: { keyword: 'roof repair', run: false }, dfs, req: { query: {} } });
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /Press Run/);
  vm = await getTool('ai/prompt-research').handler({ workspace, project, plan: PLANS.internal, input: { keyword: 'roof repair', run: true }, dfs, req: { query: {} } });
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tables[0].rows[0].volume, 1200);
  assert.equal(vm.source.cost, 0.01);
});

test('perception lexicon is a documented word count (fixture that must not be neutral)', () => {
  const p = ai.perceptionOf('Acme Roofing is reliable and honest. Other roofers are expensive.', 'Acme Roofing');
  assert.equal(p.pos, 2);
  assert.equal(p.neg, 0); // "expensive" is in a sentence that does not name the brand
  assert.equal(p.aboutUs, true);
  const p2 = ai.perceptionOf('Roofers here are expensive and slow.', 'Acme Roofing');
  assert.equal(p2.neg, 2);
  assert.equal(p2.aboutUs, false);
});
