// Lane 9 gap 9: AI-cited media, topics per outlet + one-line pitch angle (Claude, gated) + a prefilled link to
// the existing pitch drafter. Claude is injected.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables } from './helpers.js';
import { signup, ctx } from './gaps9.fixture.js';

delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q } = await import('../src/db.js');
const { getTool } = await import('../src/tools/registry.js');
const { config } = await import('../src/config.js');
const pr = await import('../src/tools/pr.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; });

async function seedSearches(s) {
  const a = await q('INSERT INTO pr_topic_searches (project_id, workspace_id, topic, engines, prompts, quoted_usd, status) VALUES (?, ?, "roof repair in Kentucky", "chatgpt", "[]", 0.05, "done")', [s.project.id, s.workspace.id]);
  const b = await q('INSERT INTO pr_topic_searches (project_id, workspace_id, topic, engines, prompts, quoted_usd, status) VALUES (?, ?, "storm damage", "chatgpt", "[]", 0.05, "done")', [s.project.id, s.workspace.id]);
  const run = (sid, domains) => q('INSERT INTO pr_topic_runs (search_id, engine, prompt, answer, cited_domains, cost) VALUES (?, "chatgpt", "p", "a", ?, 0.01)', [sid, JSON.stringify(domains)]);
  await run(a.insertId, ['kentucky.com', 'wkyt.com', 'acmeroofing.example']);
  await run(a.insertId, ['kentucky.com']);
  await run(b.insertId, ['kentucky.com', 'lex18.com']);
  await q('INSERT INTO pr_brand_profiles (project_id, workspace_id, name, website, industry, scope, bio) VALUES (?, ?, "Acme Roofing", "acmeroofing.example", "roofing", "Richmond and Lexington KY", "Roof repair and replacement for homeowners.")', [s.project.id, s.workspace.id]);
  return { a: a.insertId, b: b.insertId };
}

test('parseAngles keeps only asked domains, one line each', () => {
  const out = pr.parseAngles('kentucky.com | Local roofer explains what storm season means for Richmond homes\n- wkyt.com: How to spot hail damage before it leaks\nevil.com | nope\nkentucky.com | duplicate', ['kentucky.com', 'wkyt.com']);
  assert.deepEqual(Object.keys(out).sort(), ['kentucky.com', 'wkyt.com']);
  assert.match(out['kentucky.com'], /^Local roofer/);
});

test('topic tab: topics per outlet, angles need the key, then come from the topic + brand facts only; pitch link is prefilled', async () => {
  const s = await signup(app);
  const ids = await seedSearches(s);
  const tool = getTool('pr/ai-cited-media');
  const vm = await tool.handler(ctx(s, { tab: 'topic' }, { search: String(ids.a) }));
  const t = vm.tables[0];
  assert.ok(t.columns.some((c) => c.key === 'topics') && t.columns.some((c) => c.key === 'angle') && t.columns.some((c) => c.key === 'pitch'));
  const ky = t.rows.find((r) => r.domain === 'kentucky.com');
  assert.deepEqual(ky.topics.split('; ').sort(), ['roof repair in Kentucky', 'storm damage']);
  assert.equal(ky.angle, null);
  assert.equal(ky.pitchHref, `/pr/emails?tab=pitch&project=${s.project.id}&outlet=kentucky.com`);
  assert.equal(t.rows.find((r) => r.domain === 'acmeroofing.example').pitchHref, null, 'no pitch to ourselves');

  // no key: nothing drafted, honest note
  let calls = 0;
  pr.deps.claude = async () => { calls++; return { text: '', usage: {}, model: 'm' }; };
  const noKey = await tool.handler(ctx(s, { tab: 'topic', run: true }, { search: String(ids.a), action: 'angles' }));
  assert.equal(calls, 0);
  assert.match(noKey.flash, /need ANTHROPIC_API_KEY/);

  // with the key: one call, facts = topic + brand profile, angles stored for this topic
  config.anthropicKey = 'k';
  let prompt = null;
  pr.deps.claude = async (a) => { calls++; prompt = a; return { text: 'kentucky.com | A Richmond roofer on what homeowners should check after a storm\nwkyt.com | Roof repair questions Lexington viewers ask most', usage: { output: 30 }, model: 'm' }; };
  const ran = await tool.handler(ctx(s, { tab: 'topic', run: true }, { search: String(ids.a), action: 'angles' }));
  assert.equal(calls, 1);
  assert.match(prompt.user, /Topic the outlets were cited for: roof repair in Kentucky/);
  assert.match(prompt.user, /Bio: Roof repair and replacement for homeowners\./);
  assert.equal(prompt.user.split('Outlets:\n')[1], 'kentucky.com\nwkyt.com', 'our own domain is not an outlet to pitch');
  assert.match(prompt.system, /Use ONLY the topic and the brand facts/);
  assert.match(ran.flash, /Pitch angles written for 2 of 2/);
  const ky2 = ran.tables[0].rows.find((r) => r.domain === 'kentucky.com');
  assert.match(ky2.angle, /after a storm/);
  assert.equal(ky2.pitchHref, `/pr/emails?tab=pitch&project=${s.project.id}&outlet=kentucky.com&angle=${encodeURIComponent(ky2.angle)}`);
  await tool.handler(ctx(s, { tab: 'topic', run: true }, { search: String(ids.a), action: 'angles' }));
  assert.equal(calls, 1, 'every outlet already has an angle: no second call');

  // runs tab also gets the topics column (outlets cited in topic searches)
  const runsVm = await tool.handler(ctx(s, {}, {}));
  assert.equal(runsVm.state, 'empty', 'no prompt-tracking runs: unchanged honest empty state');

  // pages render; the drafter opens prefilled
  const html = await app.inject({ method: 'GET', url: `/pr/ai-cited-media?tab=topic&project=${s.project.id}&search=${ids.a}`, headers: { cookie: s.cookie } });
  assert.equal(html.statusCode, 200);
  assert.match(load(html.body)('h3').text(), /Pitch angles for "roof repair in Kentucky"/);
  assert.match(html.body, /after a storm/);
  const drafter = await app.inject({ method: 'GET', url: ky2.pitchHref, headers: { cookie: s.cookie } });
  assert.equal(drafter.statusCode, 200);
  assert.match(drafter.body, /value="kentucky.com"/);
  assert.match(drafter.body, /what homeowners should check after a storm<\/textarea>/);
});
