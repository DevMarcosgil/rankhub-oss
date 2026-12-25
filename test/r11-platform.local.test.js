// r11 platform track, Local/GBP/AI writers: BUG-034 (Description Writer says why it drafted nothing and does not pay
// for the same failure twice), BUG-035 (GBP audit wording by vertical; the two scores labelled), BUG-036 (listings:
// 40101 retried once, list pages not counted), BUG-039 (grounding redirect hosts are not competitors), BUG-063 (map
// grid gate states the run time). No live Claude or DataForSEO: every call is faked.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const qt = await import('../src/tools/quick-tools.js');
const local = await import('../src/tools/local.js');
const audit = await import('../src/harvest/gbp-audit.js');
const llm = await import('../src/integrations/llm-direct.js');
const grid = await import('../src/jobs/map_rank_run.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; });
after(async () => { config.anthropicKey = ''; const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t-r11", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
const ctx = ({ workspace, project }, input = {}, query = {}) => ({ req: { query, auth: { user: { ui_mode: 'advanced', role: 'owner' } } }, user: { id: 1, role: 'owner' }, workspace, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, keyword: '', run: false, ...input }, dfs: null, log: { info() {}, error() {} } });

// ---------- BUG-034 ----------
test('BUG-034: extractVariants reads object variants and names the reason when there are none', () => {
  assert.deepEqual(qt.extractVariants({ text: JSON.stringify({ variants: [{ label: 'A', text: 'One.' }, { description: 'Two.' }] }) }).variants, ['One.', 'Two.']);
  assert.deepEqual(qt.extractVariants({ text: '["One.","Two."]' }).variants, ['One.', 'Two.']);
  assert.match(qt.extractVariants({ text: '' }).reason, /empty reply/);
  assert.match(qt.extractVariants({ text: 'Sure! Here are two descriptions: ...' }).reason, /not the JSON/);
  assert.match(qt.extractVariants({ text: '{"variants":["cut off', truncated: true }).reason, /output limit/);
  assert.match(qt.extractVariants({ text: '{"variants":[]}' }).reason, /no description text/);
});

test('BUG-034: 0 variants surfaces the reason; the same notes are not re-sent; retry=1 sends again', async () => {
  const s = await seed();
  config.anthropicKey = 'k';
  const saved = qt.deps.claude;
  const calls = [];
  qt.deps.claude = async (a) => { calls.push(a); return { text: 'I cannot write JSON today.', usage: { input: 5, output: 5 }, model: 'm' }; };
  const realWarn = console.warn; const warned = []; console.warn = (m) => warned.push(String(m));
  try {
    const h = getTool('local/gbp-description').handler;
    let vm = await h(ctx(s, { run: true }, { run: '1', f: '1', notes: '' }));
    assert.equal(calls.length, 2, 'one retry after an unusable reply');
    assert.match(calls[1].user, /could not be used/);
    assert.match(vm.flash, /Drafted 0 variants: the reply was not the JSON asked for/);
    assert.match(vm.extra.failure.reason, /not the JSON/);
    assert.ok(warned.some((w) => /\[gbp-description\] 0 variants after 2 call/.test(w)), 'logged');
    vm = await h(ctx(s, { run: true }, { run: '1', f: '1', notes: '' }));
    assert.equal(calls.length, 2, 'same notes, same failure: no new Claude call');
    assert.match(vm.flash, /Not sent again/);
    vm = await h(ctx(s, { run: true }, { run: '1', f: '1', notes: 'Serves Berea' }));
    assert.equal(calls.length, 4, 'changed notes are a new request');
    await h(ctx(s, { run: true }, { run: '1', f: '1', notes: 'Serves Berea', retry: '1' }));
    assert.equal(calls.length, 6, 'Try again anyway sends it');
    // a failed call is not retried
    qt.deps.claude = async (a) => { calls.push(a); throw new Error('overloaded'); };
    vm = await h(ctx(s, { run: true }, { run: '1', f: '1', notes: 'new note' }));
    assert.equal(calls.length, 7);
    assert.match(vm.flash, /Claude call failed: overloaded/);
    // a good draft later still shows, and an earlier failure does not hide it
    qt.deps.claude = async (a) => { calls.push(a); return { text: JSON.stringify({ variants: [{ text: 'Acme Roofing is a roofing contractor in Richmond, Kentucky, repairing flat and shingle roofs for homes and small businesses across Madison County.' }] }), usage: {}, model: 'm' }; };
    vm = await h(ctx(s, { run: true }, { run: '1', f: '1', notes: 'object reply' }));
    assert.equal(vm.state, 'ok');
    assert.equal(vm.extra.latest.variants.length, 1);
  } finally { qt.deps.claude = saved; console.warn = realWarn; }
});

// ---------- BUG-035 ----------
const realtyPass = () => audit.scoreGbpAudit({ info: { category: 'Real estate agent' } }).checks.find((c) => c.id === 'P-A3').pass;
test('BUG-035: a roofer is not held to the KREC brokerage rule; realty keeps it; stored results are re-worded', () => {
  const roofer = audit.scoreGbpAudit({ info: { title: 'Acme Roofing', category: 'Roofing contractor', description: 'x'.repeat(300) } });
  assert.equal(roofer.vertical, 'roofing');
  const b1 = roofer.checks.find((c) => c.id === 'P-B1');
  assert.doesNotMatch(b1.text, /KREC|brokerage/);
  assert.doesNotMatch(b1.fix || '', /KREC|brokerage/);
  assert.match(roofer.checks.find((c) => c.id === 'P-A3').pass, /Roofing contractor/);
  assert.match(realtyPass(), /Real estate agent/);
  assert.ok(!JSON.stringify(roofer.checks).includes('KREC'));
  const realty = audit.scoreGbpAudit({ info: { title: 'Acme Property Group', category: 'Real estate agent', description: 'x'.repeat(300) } });
  assert.equal(realty.vertical, 'real_estate');
  assert.match(realty.checks.find((c) => c.id === 'P-B1').text, /brokerage \(KREC\)/);
  // An audit saved before the fix carries the realty wording; the page re-words it from the profile category.
  const old = { ...roofer, vertical: undefined, checks: roofer.checks.map((c) => (c.id === 'P-B1' ? { ...c, text: realty.checks.find((x) => x.id === 'P-B1').text } : c)) };
  delete old.vertical;
  assert.doesNotMatch(audit.adaptResult(old).checks.find((c) => c.id === 'P-B1').text, /KREC/);
});

test('BUG-035: the GBP audit page labels both scores and explains the difference', async () => {
  const s = await seed();
  await q('INSERT INTO gbp_snapshots (project_id, data) VALUES (?, ?)', [s.project.id, JSON.stringify({ profile: { title: 'Acme Roofing', category: 'Roofing contractor', description: 'Roof repair in Richmond.', phone: '+15550100100' } })]);
  const res = audit.scoreGbpAudit({ info: { title: 'Acme Roofing', category: 'Roofing contractor', cid: '123' } });
  await q('INSERT INTO gbp_audits (workspace_id, cid, label, state, result, raw, started_at, finished_at) VALUES (?, "123", "CRR", "done", ?, ?, NOW(), NOW())', [s.workspace.id, JSON.stringify(res), JSON.stringify({})]).catch(async (e) => {
    // schema guard: fall back to the minimum columns
    if (!/Unknown column/.test(e.message)) throw e;
    await q('INSERT INTO gbp_audits (workspace_id, cid, state, result) VALUES (?, "123", "done", ?)', [s.workspace.id, JSON.stringify(res)]);
  });
  const vm = await getTool('local/gbp-audit').handler({ ...ctx(s, {}, { cid: '123' }), input: { cid: '123', run: false } });
  assert.equal(vm.state, 'ok', vm.message);
  assert.ok(vm.kpis.some((k) => k.label === 'Paige score'));
  const optK = vm.kpis.find((k) => k.label === 'GBP Optimization rubric');
  assert.ok(optK, 'the other score is shown, labelled');
  assert.match(optK.value, /\/100$/);
  assert.match(vm.computed, /Two scores, two rulebooks/);
  assert.ok(!JSON.stringify(vm.tables).includes('KREC'), 'no KREC wording on a roofer audit');
});

// ---------- BUG-036 ----------
test('BUG-036: a directory list page is not counted as our listing; a matching hit on the same site wins', () => {
  const biz = { name: 'Acme Roofing', phone: '555-010-0100', address: '' };
  const items = [
    { domain: 'www.thumbtack.com', url: 'https://www.thumbtack.com/ky/lexington/roof-repair/', title: 'The 10 Best Roofing Repair Services in Lexington, KY', description: 'Compare top-rated roofers near you.' },
    { domain: 'yelp.com', url: 'https://yelp.com/search?x', title: 'Top 10 Best Roofers in Richmond', description: 'Find roofers' },
    { domain: 'yelp.com', url: 'https://yelp.com/biz/Acme Roofing', title: 'Acme Roofing - Richmond KY', description: '(555) 010-0100' },
  ];
  const { rows, summary } = local.napCheck(items, biz);
  const by = Object.fromEntries(rows.map((r) => [r.domain, r]));
  assert.equal(by['thumbtack.com'].found, false);
  assert.equal(by['thumbtack.com'].status, 'not ours');
  assert.equal(by['yelp.com'].found, true);
  assert.equal(by['yelp.com'].url, 'https://yelp.com/biz/Acme Roofing');
  assert.equal(by['yelp.com'].status, 'match');
  assert.equal(summary.found, 1);
});

test('BUG-036: DataForSEO 40101 is retried once; a second 40101 or any other error is not retried', async () => {
  const mk = (codes) => { const calls = []; return { calls, call: async (ep, task) => { calls.push(task); const c = codes.shift(); if (c) { const e = new Error(`DataForSEO API ${c}: x`); e.code = c; throw e; } return { result: [], cost: 0.002, cached: false }; } }; };
  let d = mk([40101]);
  assert.equal((await local.listingSerp(d, { keyword: 'k' })).cost, 0.002);
  assert.equal(d.calls.length, 2);
  d = mk([40101, 40101]);
  await assert.rejects(local.listingSerp(d, { keyword: 'k' }), /40101/);
  assert.equal(d.calls.length, 2);
  d = mk([40200]);
  await assert.rejects(local.listingSerp(d, { keyword: 'k' }), /40200/);
  assert.equal(d.calls.length, 1);
});

// ---------- BUG-039 ----------
test('BUG-039: grounding redirect hosts are dropped from cited domains and from AI Competitor Research', async () => {
  assert.equal(llm.isRedirectHost('vertexaisearch.cloud.google.com'), true);
  assert.equal(llm.isRedirectHost('www.yelp.com'), false);
  assert.deepEqual(llm.cleanCited(['vertexaisearch.cloud.google.com', 'www.Yelp.com', 'yelp.com', 'bbb.org']), ['yelp.com', 'bbb.org']);
  const s = await seed();
  const pid = (await q('INSERT INTO ai_prompts (project_id, prompt) VALUES (?, "best roofer richmond ky")', [s.project.id]).catch(() => ({ insertId: 1 }))).insertId;
  for (let i = 0; i < 3; i++) await q('INSERT INTO ai_runs (project_id, prompt_id, engine, model, prompt, answer, mentions_brand, mentions_domain, cited_domains, cost) VALUES (?, ?, "gemini", "g", "best roofer richmond ky", "Try Acme Roofing.", 0, 0, ?, 0)', [s.project.id, pid, JSON.stringify(['vertexaisearch.cloud.google.com', 'acmeroofing.com'])]);
  const vm = await getTool('ai/competitor-research').handler(ctx(s));
  const doms = vm.tables[0].rows.map((r) => r.domain);
  assert.ok(doms.includes('acmeroofing.com'));
  assert.ok(!doms.includes('vertexaisearch.cloud.google.com'), 'redirect host is not a competitor');
  assert.ok(!vm.tables[1].rows.some((r) => r.domain === 'vertexaisearch.cloud.google.com'));
});

test('BUG-039: a Gemini answer is cited by the chunk title, never the redirect URL', () => {
  const p = llm.parseGemini({ candidates: [{ content: { parts: [{ text: 'See https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc', title: 'acmeroofing.com' } }] } }] });
  assert.deepEqual(p.domains, ['acmeroofing.com']);
});

// ---------- BUG-063 ----------
test('BUG-063: the grid gate states the run time next to the price', async () => {
  assert.equal(grid.gridDuration(3).cells, 9);
  assert.match(grid.gridDuration(3).text, /^about \d+ s to \d+ s$/);
  assert.match(grid.gridDuration(7).text, /min/);
  const s = await seed();
  await q('UPDATE projects SET settings = ? WHERE id = ?', [JSON.stringify({ lat: 37.7479, lon: -84.2947, business_name: 'Acme Roofing' }), s.project.id]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [s.project.id]);
  const vm = await getTool('local/map-rank').handler({ ...ctx({ ...s, project }, { keyword: 'roof repair' }, { keyword: 'roof repair', grid: '7' }), input: { keyword: 'roof repair', run: false, location: project.location_code } });
  assert.ok(vm.extra.duration, 'duration on the view model');
  assert.ok(vm.extra.durations[7].text);
});
