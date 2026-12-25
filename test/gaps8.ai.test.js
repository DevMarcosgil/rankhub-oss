// Lane 8, gap 1: AI Brand Performance on local prompts (generic vs local sets, SoV, position, sentiment,
// Claude classification + recommendations). Fakes only: no engine or Claude call leaves the process.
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
const { config } = await import('../src/config.js');
const { PLANS } = await import('../src/plans.js');
const ai = await import('../src/tools/ai.js');
const { getTool } = await import('../src/tools/registry.js');
const lp = await import('../src/engines/local-prompts.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; });
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const SETTINGS = { service_areas: { cities: ['Beattyville KY', 'Richmond KY'], zips: ['41311'], counties: ['Lee County Kentucky'] } };
async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w8", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, settings) VALUES (?, "Acme Property Group", "acmeproperty.example", 1017874, ?)', [ws.insertId, JSON.stringify(SETTINGS)]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
const ctx = (s, query = {}, method = 'GET') => ({ req: { query, method }, user: { id: 1, role: 'owner' }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { date: '90d', run: false }, log: { info() {}, error() {} } });
const run = (c) => getTool('ai/brand-performance').handler(c);

const LOCAL_ANSWER = 'Here are agents to consider in Beattyville:\n1. **Kentucky Land Pros** - long track record with rural land.\n2. **Acme Property Group** - reliable, local and knowledgeable about Lee County.\n3. Mountain Homes Group: mixed reviews.\nSee https://acmeproperty.example/campton/ and https://www.zillow.com/x';
const GENERIC_ANSWER = 'Top national brokerages include:\n1. **Keller Williams** - large network.\n2. **RE/MAX** - established brand.\nSource: https://www.zillow.com/agents';

async function seedRuns(s) {
  const g = await q('INSERT INTO ai_prompts (project_id, prompt, engines) VALUES (?, "best real estate agent", "chatgpt")', [s.project.id]);
  const l = await q('INSERT INTO ai_prompts (project_id, prompt, engines, prompt_set) VALUES (?, "best real estate agent in Beattyville KY", "chatgpt", "local")', [s.project.id]);
  const ins = (pid, prompt, answer, brand, cited) => q('INSERT INTO ai_runs (project_id, prompt_id, engine, model, prompt, answer, mentions_brand, mentions_domain, cited_domains, cost) VALUES (?, ?, "chatgpt", "gpt-4.1-mini", ?, ?, ?, ?, ?, 0.02)', [s.project.id, pid, prompt, answer, brand, brand, JSON.stringify(cited)]);
  await ins(g.insertId, 'best real estate agent', GENERIC_ANSWER, 0, ['zillow.com']);
  await ins(g.insertId, 'best real estate agent', GENERIC_ANSWER, 0, ['zillow.com']);
  await ins(l.insertId, 'best real estate agent in Beattyville KY', LOCAL_ANSWER, 1, ['acmeproperty.example', 'zillow.com']);
  return { genericId: g.insertId, localId: l.insertId };
}

test('localPromptSet: Kentucky locale prompts from cities, counties and ZIPs; vertical from the domain', () => {
  const set = lp.localPromptSet({ name: 'Acme Property Group', domain: 'acmeproperty.example', settings: JSON.stringify(SETTINGS) });
  assert.ok(set.prompts.includes('best real estate agent in Beattyville KY'), set.prompts.join(' | '));
  assert.ok(set.prompts.includes('who sells land in Lee County Kentucky'));
  assert.ok(set.prompts.some((p) => p.includes('41311')));
  assert.ok(set.prompts.some((p) => /Kentucky$/.test(p) && p.includes('Beattyville')), 'KY spelled out as an alternate');
  assert.ok(set.prompts.length <= lp.MAX_LOCAL_PROMPTS);
  assert.equal(set.basis.vertical, 'realty');
  const roof = lp.localPromptSet({ name: 'Acme Roofing', domain: 'acmeroofing.example', location_code: 1017818 });
  assert.ok(roof.prompts.includes('best roofer in Lexington KY'), roof.prompts.join(' | '));
  const custom = lp.localPromptSet({ name: 'X', domain: 'x.com', settings: { service_terms: ['tree service'], service_areas: { cities: ['Berea KY'] } } });
  assert.ok(custom.prompts.includes('best tree service in Berea KY'));
});

test('extractBrands + brandStats: heuristic order, share of voice, avg position, lexicon sentiment, cited domains', () => {
  const b = ai.extractBrands(LOCAL_ANSWER, { brand: 'Acme Property Group' });
  assert.deepEqual(b.map((x) => x.name), ['Kentucky Land Pros', 'Acme Property Group', 'Mountain Homes Group']);
  const st = ai.brandStats([{ id: 1, answer: LOCAL_ANSWER, cited: ['acmeproperty.example', 'zillow.com'] }, { id: 2, answer: GENERIC_ANSWER, cited: ['zillow.com'] }], { brand: 'Acme Property Group', domain: 'acmeproperty.example' });
  assert.equal(st.mentionTotal, 5);
  assert.equal(st.ourSov, 20);
  assert.equal(st.ourAvgPos, 2);
  assert.equal(st.us.favorable, 100, 'reliable/local/knowledgeable in the sentence naming us');
  assert.equal(st.us.sentimentBy, 'lexicon');
  assert.equal(st.rows.find((r) => r.brand === 'Mountain Homes Group').negative, 100, '"mixed" is in the negative lexicon');
  assert.deepEqual(st.cited[0], { domain: 'zillow.com', n: 2, ours: '', share: 100 });
  assert.equal(st.categories.length, 0, 'no categories without Claude');
});

test('brand performance: save local set, priced run needs the tick, generic vs local side by side', async () => {
  const s = await seed();
  // empty state suggests the locale set
  let vm = await run(ctx(s));
  assert.equal(vm.view, 'ai-brand-performance');
  assert.equal(vm.extra.saved, false);
  assert.match(vm.extra.localText, /best real estate agent in Beattyville KY/);
  // save (POST) -> prompts stored as the local set
  vm = await run(ctx(s, { action: 'save-local', local_prompts: 'best real estate agent in Beattyville KY\nwho sells land in Lee County Kentucky' }, 'POST'));
  assert.match(vm.flash, /Saved 2 local prompt/);
  const rows = await q('SELECT prompt, prompt_set, active FROM ai_prompts WHERE project_id = ? ORDER BY id', [s.project.id]);
  assert.deepEqual(rows.map((r) => `${r.prompt_set}:${r.active}`), ['local:1', 'local:1']);
  // the quote prices every ready engine (DataForSEO lane: 4 engines x 2 prompts x $0.02)
  assert.equal(vm.extra.quote.runs, 8);
  assert.equal(vm.extra.quote.total, 0.16);
  // run without the confirmation tick -> nothing queued
  vm = await run(ctx(s, { action: 'run-local' }, 'POST'));
  assert.match(vm.flash, /Tick the confirmation/);
  assert.equal(await one('SELECT id FROM jobs WHERE type = "ai_run"'), null);
  // a GET with action=run-local never queues either
  await run(ctx(s, { action: 'run-local', confirm: '1' }, 'GET'));
  assert.equal(await one('SELECT id FROM jobs WHERE type = "ai_run"'), null);
  vm = await run(ctx(s, { action: 'run-local', confirm: '1' }, 'POST'));
  assert.match(vm.flash, /Queued job #\d+: 8 answers/);
  const job = await one('SELECT payload FROM jobs WHERE type = "ai_run"');
  const payload = typeof job.payload === 'string' ? JSON.parse(job.payload) : job.payload;
  assert.equal(payload.promptIds.length, 2);
  // editing the set pauses removed prompts
  await run(ctx(s, { action: 'save-local', local_prompts: 'who sells land in Lee County Kentucky' }, 'POST'));
  assert.equal((await one('SELECT COUNT(*) AS n FROM ai_prompts WHERE project_id = ? AND active = 1', [s.project.id])).n, 1);
});

test('brand performance numbers: generic shows 0% while local names us; Claude lanes gated', async () => {
  const s = await seed();
  await seedRuns(s);
  let vm = await run(ctx(s));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.generic.answers, 2);
  assert.equal(vm.extra.generic.ourSov, 0);
  assert.equal(vm.extra.local.answers, 1);
  assert.equal(vm.extra.local.ourSov, 33.3);
  assert.equal(vm.extra.local.ourAvgPos, 2);
  assert.equal(vm.kpis[0].value, '33.3%');
  const localTable = vm.tables.find((t) => t.title.startsWith('Share of voice by brand: local'));
  assert.equal(localTable.rows.find((r) => r.ours === 'yes').brand, 'Acme Property Group');
  assert.match(vm.tables.find((t) => t.title === 'Sentiment by category (local)').note, /ANTHROPIC_API_KEY/);
  assert.equal(vm.tables.find((t) => t.title === 'Top cited domains (local)').rows.find((r) => r.ours === 'yes').domain, 'acmeproperty.example');
  assert.match(vm.computed, /Share of voice = answers naming the brand/);
  // classify without a key -> flash, no rows
  vm = await run(ctx(s, { action: 'classify', confirm: '1' }, 'POST'));
  assert.match(vm.flash, /ANTHROPIC_API_KEY/);
  assert.equal(await one('SELECT run_id FROM ai_run_analysis'), null);
});

test('brand performance with Claude: classification (one batched call) and recommendations from the numbers', async () => {
  const s = await seed();
  await seedRuns(s);
  config.anthropicKey = 'test-key';
  const calls = [];
  const before = ai.deps.claude;
  try {
    ai.deps.claude = async ({ system, user }) => {
      calls.push({ system, user });
      if (/label answers/.test(system)) {
        const items = JSON.parse(user.slice(user.indexOf('Answers:\n') + 9));
        return { text: JSON.stringify(items.map((it) => (/Beattyville/.test(it.prompt)
          ? { id: it.id, brands: [{ name: 'Kentucky Land Pros', position: 1, sentiment: 'neutral' }, { name: 'Acme Property Group', position: 2, sentiment: 'favorable' }], categories: [{ category: 'Local knowledge', sentiment: 'favorable' }], drivers: ['knows rural land'] }
          : { id: it.id, brands: [{ name: 'Keller Williams', position: 1, sentiment: 'neutral' }], categories: [], drivers: [] }))), model: 'claude-test', usage: { input: 900, output: 300 } };
      }
      return { text: '1. Local share of voice is 50%; add Lee County pages.', model: 'claude-test', usage: { input: 300, output: 80 } };
    };
    let vm = await run(ctx(s));
    assert.equal(vm.extra.unclassified, 3);
    assert.ok(vm.extra.classifyPrice > 0);
    vm = await run(ctx(s, { action: 'classify' }, 'POST'));
    assert.match(vm.flash, /Tick the confirmation/);
    assert.equal(calls.length, 0);
    vm = await run(ctx(s, { action: 'classify', confirm: '1' }, 'POST'));
    assert.equal(calls.length, 1, 'three answers in one batch');
    assert.match(vm.flash, /Classified 3 answer/);
    assert.equal((await one('SELECT COUNT(*) AS n FROM ai_run_analysis')).n, 3);
    assert.equal(vm.extra.local.us.sentimentBy, 'Claude');
    assert.equal(vm.extra.local.ourSov, 50);
    assert.equal(vm.extra.local.categories[0].category, 'local knowledge');
    assert.equal(vm.tables.find((t) => t.title.startsWith('Business drivers')).rows[0].driver, 'knows rural land');
    // a re-render reads the stored labels at $0
    calls.length = 0;
    vm = await run(ctx(s));
    assert.equal(calls.length, 0);
    assert.equal(vm.extra.unclassified, 0);
    vm = await run(ctx(s, { action: 'recommend' }, 'POST'));
    assert.equal(calls.length, 1);
    const sent = JSON.parse(calls[0].user);
    assert.equal(sent.local_prompts.our_share_of_voice_pct, 50);
    assert.equal(sent.generic_prompts.our_share_of_voice_pct, 0);
    assert.match(vm.extra.reco.body, /Lee County/);
    assert.ok(await one('SELECT id FROM lane8_notes WHERE kind = "ai_reco"'));
  } finally { ai.deps.claude = before; }
});

test('live defect 2026-10-12: advice headings, phone numbers, addresses and durations are not counted as brands', () => {
  const answer = [
    'Hiring a roofer in Richmond, KY:',
    '1. **Smith Roofing** - family owned, call 859-376-7663.',
    '2. **Written estimates**: get them in writing.',
    '3. **Red flags**: door-to-door storm chasers.',
    '4. **Questions to ask**: insurance and warranty.',
    '5. **References**: ask for three recent jobs.',
    '6. **Payment terms**: never pay in full up front.',
    'Office: **384 Anna Hume Blvd., Richmond, KY 40475**. Phone **859-376-7663**. Typical inspection: **60–90 minutes**.',
  ].join('\n');
  assert.deepEqual(ai.extractBrands(answer, {}).map((b) => b.name), ['Smith Roofing']);
  for (const n of ['859-376-7663', '(859) 376-7663', '384 Anna Hume Blvd., Richmond, KY 40475', '60–90 minutes', '2 hours']) assert.equal(ai.isNonBrand(n), true, n);
  for (const n of ['Smith Roofing', '84 Lumber', 'RE/MAX', 'eXp Realty']) assert.equal(ai.isNonBrand(n), false, n);
  // single-word and odd-case real brands still pass the heuristic
  assert.deepEqual(ai.extractBrands('1. **Pinnacle** - big crew.\n2. **eXp Realty** - agents.\n3. **84 Lumber** - supplies.', {}).map((b) => b.name), ['Pinnacle', 'eXp Realty', '84 Lumber']);
  // review 2026-10-12: a brand that starts with a number and a time unit is a brand, not a duration
  for (const n of ['3 Day Blinds', '24 Hour Fitness', '1 Hour Heating & Air']) assert.equal(ai.isNonBrand(n), false, n);
  for (const n of ['30 minutes', '2-3 days', '1 to 2 weeks', '45 minutes or less', '2 hours max', '10 years old']) assert.equal(ai.isNonBrand(n), true, n);
  // review 2026-10-12: lowercase connectors (by/on/at/in/to/with) inside a title-case name
  assert.deepEqual(ai.extractBrands('1. **3 Day Blinds** - shades.\n2. **Kitchens by Design** - remodels.\n3. **Roofs on Main** - repairs.\n4. **Built to Last Construction** - framing.', {}).map((b) => b.name), ['3 Day Blinds', 'Kitchens by Design', 'Roofs on Main', 'Built to Last Construction']);
});
