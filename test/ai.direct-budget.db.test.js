// Synthetic provider replies exercise the real prompt tracker, reservation ledger and queue.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'fixture';
process.env.DATAFORSEO_PASSWORD = 'fixture';
process.env.ANTHROPIC_API_KEY = 'fixture';
process.env.OPENAI_API_KEY = 'fixture';
process.env.GEMINI_API_KEY = 'fixture';
process.env.AI_INPUT_USD_PER_MILLION = '2';
process.env.AI_OUTPUT_USD_PER_MILLION = '10';
const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const { withFlags } = await import('../src/context.js');
const { q, one, closePool } = await import('../src/db.js');
const { enqueue, tick } = await import('../src/jobs.js');
const { deps, runOne, engineStatus, quoteEngine } = await import('../src/jobs/ai_run.js');
const direct = await import('../src/integrations/llm-direct.js');
const minimal = await import('../src/integrations/anthropic-min.js');
const calls = [];
const fake = async (url) => {
  calls.push(url);
  return { ok: true, status: 200, json: async () => ({
    model: config.anthropicModel, content: [{ type: 'text', text: 'See https://example.test/info' }],
    usage: { input_tokens: 100, output_tokens: 20 },
  }) };
};
before(() => assert.ok(ok, 'A test DB is required.'));
beforeEach(async () => {
  await resetTables();
  config.aiWorkspaceCaps = true;
  config.anthropicKey = 'fixture';
  calls.length = 0;
  deps.anthropicHttp = fake;
  deps.directHttp = fake;
  deps.http = fake;
});
after(closePool);
async function tenant(slug = 'alpha') {
  const wid = (await q('INSERT INTO workspaces (name,slug,plan) VALUES (?,?,?)', [slug, slug, 'pro'])).insertId;
  const pid = (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [wid, slug, slug + '.example'])).insertId;
  return { workspace: { id: wid }, project: { id: pid, workspace_id: wid }, engine: 'claude', prompt: 'Find a roofer' };
}
const scope = (t) => ({ workspaceId: t.workspace.id, projectId: t.project.id, allowPaid: true });
const run = (t, flags = {}) => withFlags({ ...scope(t), ...flags }, () => runOne(t));

test('an authorized direct Claude search reserves and settles the same amount it reports', async () => {
  const t = await tenant();
  let held;
  deps.anthropicHttp = async (...args) => {
    held = await one('SELECT state, provider, estimated_usd FROM spend_reservations WHERE workspace_id=?', [t.workspace.id]);
    return fake(...args);
  };
  const result = await run(t);
  assert.equal(held?.state, 'reserved');
  assert.equal(held.provider, 'anthropic');
  assert.ok(Number(held.estimated_usd) > 0);
  assert.equal(quoteEngine('claude').per, 0.00712);
  assert.equal(result.cost, 0.0004);
  assert.deepEqual(result.cited, ['example.test']);
  assert.equal(calls.length, 1);
  const recorded = await q('SELECT r.state,r.actual_usd,l.cost_usd FROM spend_reservations r JOIN usage_provenance p ON p.reservation_id=r.id JOIN usage_ledger l ON l.id=p.ledger_id AND l.workspace_id=r.workspace_id WHERE r.workspace_id=?', [t.workspace.id]);
  assert.deepEqual(recorded.map(r => [r.state, Number(r.actual_usd), Number(r.cost_usd)]), [['settled', result.cost, result.cost]]);
});

test('direct requests require a paid action, matching workspace and real project ownership', async () => {
  const a = await tenant(), b = await tenant('beta');
  await assert.rejects(runOne(a), { code: 'run_required' });
  await assert.rejects(run(a, { allowPaid: false }), { code: 'run_required' });
  await assert.rejects(run(a, { workspaceId: b.workspace.id }), { code: 'workspace_required' });
  await assert.rejects(run(a, { projectId: b.project.id }), { code: 'workspace_required' });
  await assert.rejects(run({ ...a, project: { id: b.project.id, workspace_id: a.workspace.id } }), { code: 'workspace_required' });
  await assert.rejects(minimal.ask({ prompt: a.prompt, http: fake }), { code: 'run_required' });
  assert.equal(calls.length, 0);
});

test('a projection above the workspace cap blocks direct calls before transport, including calls from a job', async () => {
  const t = await tenant();
  await q('INSERT INTO crm_ai_settings (workspace_id, enabled, plan, monthly_cap_cents) VALUES (?,1,?,1)', [t.workspace.id, 'capped']);
  await assert.rejects(run(t), { code: 'ai_cap_reached', statusCode: 402 });
  const id = (await q('INSERT INTO ai_prompts (project_id,prompt,engines) VALUES (?,?,?)', [t.project.id, t.prompt, 'claude'])).insertId;
  await enqueue('ai_run', { projectId: t.project.id, promptIds: [id] }, { workspaceId: t.workspace.id });
  await tick();
  assert.match((await one('SELECT error FROM ai_runs WHERE project_id=? AND prompt_id=?', [t.project.id, id])).error, /cap|limit|budget/i);
  assert.equal(calls.length, 0);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM spend_reservations WHERE workspace_id=?', [t.workspace.id])).n), 0);
});

test('a concurrent second prompt cannot spend a pending hold, while a different workspace can run', async () => {
  const t = await tenant(), other = await tenant('beta');
  await q('INSERT INTO crm_ai_settings (workspace_id, enabled, plan, monthly_cap_cents) VALUES (?,1,?,2)', [t.workspace.id, 'capped']);
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  deps.anthropicHttp = async (...args) => {
    if (!calls.length) {
      entered.resolve();
      await gate.promise;
    }
    return fake(...args);
  };
  const pending = run(t);
  try {
    await Promise.race([pending, entered.promise]);
    deps.anthropicHttp = fake;
    await assert.rejects(run({ ...t, prompt: 'Another prompt' }), { code: 'ai_cap_reached' });
    assert.equal((await run(other)).cost, 0.0004);
  } finally {
    gate.resolve();
    await pending;
  }
  assert.equal(calls.length, 2);
  assert.equal((await run({ ...t, prompt: 'Another prompt' })).cost, 0.0004);
});

test('a model with no pricing cannot be quoted, scheduled or sent', async () => {
  const t = await tenant();
  const model = config.anthropicModel;
  try {
    config.anthropicModel = 'unpriced-fixture';
    delete process.env.AI_INPUT_USD_PER_MILLION;
    delete process.env.AI_OUTPUT_USD_PER_MILLION;
    assert.equal(engineStatus().claude.ok, false);
    assert.equal(quoteEngine('claude'), null);
    await assert.rejects(run(t), { code: 'pricing_required' });
    assert.equal(calls.length, 0);
  } finally {
    config.anthropicModel = model;
    process.env.AI_INPUT_USD_PER_MILLION = '2';
    process.env.AI_OUTPUT_USD_PER_MILLION = '10';
  }
});

test('missing usage and a transport timeout keep a pending charge instead of reporting zero', async () => {
  const t = await tenant();
  deps.anthropicHttp = async () => ({ ok: true, json: async () => ({ content: [] }) });
  await assert.rejects(run(t), /usage|unconfirmed|uncertain/i);
  deps.anthropicHttp = async () => { throw new Error('Connection closed'); };
  await assert.rejects(run({ ...t, prompt: 'Different prompt' }), /Connection closed/);
  const records = await q('SELECT state FROM spend_reservations WHERE workspace_id=?', [t.workspace.id]);
  assert.deepEqual(records.map(r => r.state), ['uncertain', 'uncertain']);
});

test('unbounded direct search tools fail closed even if DataForSEO is configured', async () => {
  const t = await tenant();
  for (const engine of ['chatgpt', 'gemini']) {
    assert.equal(engineStatus()[engine].ok, false);
    assert.match(engineStatus()[engine].needs, /search/i);
    assert.equal(quoteEngine(engine), null);
    await assert.rejects(run({ ...t, engine }), { code: 'unbounded_search_cost' });
    await assert.rejects(direct.ask(engine, { prompt: t.prompt, http: fake }), { code: 'unbounded_search_cost' });
  }
  assert.equal(calls.length, 0);
});

test('a queued prompt from another project cannot be sent or written under the selected project', async () => {
  const t = await tenant();
  const sibling = (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [t.workspace.id, 'Sibling', 'other.example'])).insertId;
  const id = (await q('INSERT INTO ai_prompts (project_id,prompt,engines) VALUES (?,?,?)', [sibling, 'Sibling prompt', 'claude'])).insertId;
  await enqueue('ai_run', { projectId: t.project.id, queue: [{ promptId: id, engine: 'claude' }] }, { workspaceId: t.workspace.id });
  await tick();
  assert.equal((await one('SELECT state FROM jobs')).state, 'done');
  assert.equal(calls.length, 0);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM ai_runs')).n), 0);
});

test('flag off preserves legacy direct search results, search fees and no new reservations', async () => {
  config.aiWorkspaceCaps = false;
  const t = await tenant();
  for (const engine of ['chatgpt', 'gemini']) {
    assert.equal(engineStatus()[engine].ok, true);
    assert.ok(quoteEngine(engine).per > direct.RATES[engine].toolFee);
    deps.directHttp = async () => ({ ok: true, json: async () => ({ usage: { input_tokens: 100, output_tokens: 20 }, usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } }) });
    assert.equal((await runOne({ ...t, engine })).cost, direct.estimateCost(engine, 100, 20));
  }
  assert.equal((await runOne(t)).cost, direct.estimateCost('claude', 100, 20));
  assert.equal(Number((await one('SELECT COUNT(*) n FROM spend_reservations')).n), 0);
});
