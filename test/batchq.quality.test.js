// Batch Q (2026-10-02 fix plan): brand stoplist + Maps filter (E53-55, D-410), service-area factor in the
// opportunity score (E32, E156, D-413), project location for the AI endpoints (E50, E52), the ranking-moves
// digest (E144), the stale Meta text on the Poster (E110) and the YOUTUBE_API_KEY deploy passthrough (E111, D-403).
// No paid call: DataForSEO and SMTP are fakes.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const ai = await import('../src/tools/ai.js');
const opp = await import('../src/tools/opportunities.js');
const area = await import('../src/engines/service-area.js');
const rc = await import('../src/jobs/rank_check.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

// ---------- (a) brands ----------
const NOISY = `Here are agents to consider:
1. **Acme Property Group** - local knowledge in Richmond.
2. **Kentucky Real Estate Commission** - check any license here.
3. **Better Business Bureau (bbb.org)** - read complaints.
4. **Keller Williams Commonwealth** - large team.
5. Closed · Real estate agent
6. **Closed · Contractor · 5.0 (1 reviews)**
7. **Zillow** - browse listings.
8. **RE/MAX Creative Realty** - another option.`;

test('(a) extractBrands drops regulators, directories and Maps card fragments, keeps real brands', () => {
  const names = ai.extractBrands(NOISY, { brand: 'Acme Property Group' }).map((b) => b.name);
  assert.deepEqual(names, ['Acme Property Group', 'Keller Williams Commonwealth', 'RE/MAX Creative Realty']);
  for (const n of ['Kentucky Real Estate Commission', 'Better Business Bureau (bbb.org)', 'Closed · Real estate agent', 'Closed · Contractor · 5.0 (1 reviews)', 'Open 24 hours', 'Zillow', 'Angi', 'HUD', 'Kentucky Board of Housing']) assert.equal(ai.isNonBrand(n), true, n);
  for (const n of ['Acme Roofing', 'Keller Williams Commonwealth', 'Commonwealth Roofing', 'Bluegrass Roofing Authority']) assert.equal(ai.isNonBrand(n), false, n);
});

test('(a) brandStats re-scores stored runs: heuristic and Claude lists both lose the noise ($0)', () => {
  const runs = [{ id: 1, answer: NOISY, cited: [] }, { id: 2, answer: 'x', cited: [] }];
  const analyses = new Map([[2, { brands: [{ name: 'Better Business Bureau', position: 1, sentiment: 'neutral' }, { name: 'Acme Property Group', position: 2, sentiment: 'favorable' }, { name: 'Closed · Real estate agent', position: 3, sentiment: 'neutral' }] }]]);
  const st = ai.brandStats(runs, { brand: 'Acme Property Group', domain: 'acmeproperty.example', analyses });
  const brands = st.rows.map((r) => r.brand);
  assert.ok(!brands.some((b) => /Commission|Bureau|Closed|Zillow/.test(b)), brands.join(' | '));
  assert.equal(st.us.mentions, 2);
  assert.equal(st.mentionTotal, 4, 'us twice + KW + RE/MAX');
  assert.equal(st.us.sov, 50);
});

// ---------- (b) service area ----------
test('(b) service area: out-of-area city keywords are found; in-area and city-less keywords are not', () => {
  const a = area.serviceAreaOf({ location_code: 1017874, name: 'Acme Property Group' }, { markets: [1017874, 1017818] });
  assert.ok(a.has('richmond') && a.has('lexington') && a.has('berea'));
  assert.equal(area.outOfAreaCity('homes for sale in louisville ky', a), 'louisville');
  assert.equal(area.outOfAreaCity('corbin kentucky houses for sale', a), 'corbin');
  assert.equal(area.outOfAreaCity('danville ky house for sale', a), 'danville');
  assert.equal(area.outOfAreaCity('richmond ky homes for sale', a), null);
  assert.equal(area.outOfAreaCity('mount vernon ky land', a), null);
  assert.equal(area.outOfAreaCity('realtor near me', a), null);
  assert.equal(area.outOfAreaCity('roof hazard repair', a), null);
  assert.equal(area.outOfAreaCity('lexington vs louisville cost of living', a), null, 'naming an in-area city keeps it in area');
  const custom = area.serviceAreaOf({ settings: JSON.stringify({ service_areas: { cities: ['Beattyville KY'] } }) });
  assert.equal(area.outOfAreaCity('beattyville ky land', custom), null);
  assert.equal(area.outOfAreaCity('richmond ky land', custom), 'richmond');
});

const kwData = (keyword, vol, kd) => ({ keyword, keyword_info: { search_volume: vol }, keyword_properties: { keyword_difficulty: kd } });
const rankedItem = (keyword, vol, kd, pos, url) => ({ keyword_data: kwData(keyword, vol, kd), ranked_serp_element: { serp_item: { type: 'organic', rank_group: pos, url } } });

test('(b) opportunity score: Louisville / Corbin / Danville sink below in-area keywords and are labelled', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-q", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "MGR", "acmeproperty.example", 1017874)', [ws.insertId]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  const raw = { tasks: [{ status_code: 20000, result: [{ items: [
    rankedItem('homes for sale in louisville ky', 9000, 30, 12, 'https://acmeproperty.example/l'),
    rankedItem('corbin kentucky houses for sale', 2000, 10, 8, 'https://acmeproperty.example/c'),
    rankedItem('danville ky house for sale', 1500, 10, 9, 'https://acmeproperty.example/d'),
    rankedItem('richmond ky homes for sale', 800, 20, 9, 'https://acmeproperty.example/r'),
    rankedItem('berea ky land for sale', 300, 10, 14, 'https://acmeproperty.example/b'),
  ] }] }] };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [crypto.randomBytes(32).toString('hex'), opp.RANKED_ENDPOINT, JSON.stringify({ target: 'acmeproperty.example' }), JSON.stringify(raw)]);
  const o = await opp.opportunitiesFor(project);
  const order = o.top.map((r) => r.keyword);
  assert.equal(order[0], 'richmond ky homes for sale', 'in-area keyword now leads (corbin was 5400 before the factor, richmond 1920)');
  assert.ok(order.indexOf('corbin kentucky houses for sale') > order.indexOf('richmond ky homes for sale'));
  assert.equal(o.top.find((r) => r.keyword.includes('corbin')).score, 540);
  assert.equal(o.top.find((r) => r.keyword.includes('berea')).outOfArea, undefined);
  const lou = o.top.find((r) => r.keyword.includes('louisville'));
  assert.equal(lou.outOfArea, 'louisville');
  assert.equal(lou.score, Math.round(9000 * 0.7 * 2 * 0.1 * 100) / 100);
  assert.equal(o.outOfArea, 3);
  const vm = await getTool('reports/discoveries').handler({ workspace: { id: ws.insertId, plan: 'internal' }, project, plan: PLANS.internal, input: {}, req: { query: { tab: 'opportunities' }, method: 'GET' }, user: { email: 'o@x' } });
  const row = vm.tables[0].rows.find((r) => r.keyword.includes('corbin'));
  assert.match(row.area, /out of area \(corbin\) x0\.1/);
  assert.match(vm.computed, /Service area/);
});

// ---------- (c) AI location ----------
test('(c) AI endpoints use the project location: country codes pass through, KY projects are sent as US and say so', async () => {
  assert.deepEqual(ai.aiLocation({ location_code: 2840 }), { code: 2840, label: 'US', note: '' });
  const ky = ai.aiLocation({ location_code: 1017874 });
  assert.equal(ky.code, 2840);
  assert.match(ky.note, /country-level only, so Richmond KY is sent as the United States/);
  assert.equal(ai.MENTIONS_ENDPOINT, 'ai_optimization/llm_mentions/search_mentions/live', 'documented path (mirror 2026-09-04)');
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-ai", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 1017818)', [ws.insertId]);
  await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "roof repair lexington ky", 1017818, "desktop", 100)', [pr.insertId]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  const calls = [];
  const dfs = { isConfigured: () => true, items: (r) => r.result?.[0]?.items || [], call: async (ep, task) => { calls.push({ ep, task }); return { result: [{ items: [{ keyword: 'roof repair lexington ky', ai_search_volume: 12, ai_monthly_searches: [] }] }], cost: 0.01, cached: false, fetchedAt: new Date() }; } };
  const vm = await getTool('ai/prompt-research').handler({ workspace: { id: ws.insertId }, project, input: { run: true }, dfs });
  assert.equal(calls[0].task.location_code, 2840);
  assert.match(vm.message, /Lexington KY is sent as the United States/);
  assert.equal(vm.kpis[0].sub, 'US, English');
});

// ---------- (d) rank digest ----------
test('(d) rankMoves: 3+ positions, entries and exits, sorted', () => {
  const prev = [{ keyword_id: 1, keyword: 'a', position: 12 }, { keyword_id: 2, keyword: 'b', position: 5 }, { keyword_id: 3, keyword: 'c', position: 8 }, { keyword_id: 4, keyword: 'd', position: null }, { keyword_id: 5, keyword: 'e', position: 30 }];
  const cur = [{ keyword_id: 1, keyword: 'a', position: 4 }, { keyword_id: 2, keyword: 'b', position: 6 }, { keyword_id: 3, keyword: 'c', position: 15 }, { keyword_id: 4, keyword: 'd', position: 40 }, { keyword_id: 5, keyword: 'e', position: null }, { keyword_id: 6, keyword: 'f', position: 3 }];
  const m = rc.rankMoves(cur, prev);
  assert.deepEqual(m.map((x) => [x.keyword, x.kind, x.delta]), [['d', 'new', null], ['a', 'up', 8], ['c', 'down', -7], ['e', 'lost', null]]);
});

async function rankSeed(frequency = 'daily') {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-rc", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 1017818)', [ws.insertId]);
  const k1 = await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair", 1017818, "desktop")', [pr.insertId]);
  const k2 = await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "flat roof", 1017818, "desktop")', [pr.insertId]);
  const ins = (kid, kw, date, pos) => q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position) VALUES (?, ?, ?, ?, 1017818, "desktop", ?)', [pr.insertId, date, kid, kw, pos]);
  await ins(k1.insertId, 'roof repair', '2026-09-21', 15);
  await ins(k2.insertId, 'flat roof', '2026-09-21', 9);
  await ins(k1.insertId, 'roof repair', '2026-09-27', 11);
  await ins(k2.insertId, 'flat roof', '2026-09-27', 9);
  await ins(k1.insertId, 'roof repair', '2026-09-28', 6);
  await ins(k2.insertId, 'flat roof', '2026-09-28', 10);
  await q('INSERT INTO alert_settings (project_id, email, frequency, include_mentions, include_ranks) VALUES (?, "owner@example.com", ?, 1, 1)', [pr.insertId, frequency]);
  return one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
}

test('(d) daily digest compares with the previous run and sends through the mail sender; no moves, no mail', async () => {
  const project = await rankSeed('daily');
  const sent = [];
  const sender = { sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  const r = await rc.sendRankDigest(project, '2026-09-28', { sender, now: new Date('2026-09-28T12:00:00Z') });
  assert.equal(r.sent, true);
  assert.equal(r.baseDate, '2026-09-27');
  assert.equal(sent[0].to, 'owner@example.com');
  assert.match(sent[0].subject, /CRR: 1 ranking move \(1 up\)/);
  assert.match(sent[0].text, /roof repair: #11 -> #6 \(\+5\)/);
  assert.doesNotMatch(sent[0].text, /flat roof/, '1-position wobble is not a move');
  assert.ok((await one('SELECT last_sent_at FROM alert_settings WHERE project_id = ?', [project.id])).last_sent_at);
  await q('UPDATE alert_settings SET include_ranks = 0 WHERE project_id = ?', [project.id]);
  assert.equal((await rc.sendRankDigest(project, '2026-09-28', { sender })).sent, false);
  assert.equal(sent.length, 1);
});

test('(d) weekly digest goes out on Mondays against the run 7+ days earlier; the job result records it', async () => {
  const project = await rankSeed('weekly');
  const sent = [];
  const sender = { sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  const sunday = await rc.sendRankDigest(project, '2026-09-28', { sender, now: new Date('2026-09-27T12:00:00Z') });
  assert.equal(sunday.sent, false);
  assert.match(sunday.reason, /Mondays/);
  const monday = await rc.sendRankDigest(project, '2026-09-28', { sender, now: new Date('2026-09-28T12:00:00Z') });
  assert.equal(monday.baseDate, '2026-09-21');
  assert.match(sent[0].text, /roof repair: #15 -> #6 \(\+9\)/);
  const src = fs.readFileSync(new URL('../src/jobs/rank_check.js', import.meta.url), 'utf8');
  assert.match(src, /sendRankDigest\(project, runDate\)/, 'the rank_check job calls the digest after a run');
});

// ---------- (e) poster text, (f) deploy passthrough ----------
test('(e) Poster empty state does not say "Without a Meta token" when Meta is connected', async () => {
  const meta = await import('../src/integrations/meta.js');
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-so", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "MGR", "acmeproperty.example", 1017874)', [ws.insertId]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]);
  const vm = await getTool('social/poster').handler({ workspace: { id: ws.insertId }, project, input: {}, req: { query: {} } });
  if (meta.isConfigured()) assert.doesNotMatch(vm.message, /Without a Meta token/);
  else assert.match(vm.message, /Without a Meta token/);
  const src = fs.readFileSync(new URL('../src/tools/social.js', import.meta.url), 'utf8');
  assert.match(src, /Meta is connected, so it publishes/);
});

test('(f) deploy.py passes YOUTUBE_API_KEY through (D-403)', () => {
  const py = fs.readFileSync(new URL('../scripts/deploy.py', import.meta.url), 'utf8');
  const list = py.match(/passthrough = \[([\s\S]*?)\]/)[1];
  assert.match(list, /'YOUTUBE_API_KEY'/);
});

test('(f) deploy.py does NOT pass the AI model prices (Hostinger env replace rejects a growing var count); config.js defaults price the calls (#104 r9)', async () => {
  const py = fs.readFileSync(new URL('../scripts/deploy.py', import.meta.url), 'utf8');
  const list = py.match(/passthrough = \[([\s\S]*?)\]/)[1];
  assert.doesNotMatch(list, /AI_INPUT_USD_PER_MILLION/);
  assert.doesNotMatch(list, /AI_OUTPUT_USD_PER_MILLION/);
  const { aiPrices, AI_DEFAULT_PRICES } = await import('../src/config.js');
  assert.deepEqual(aiPrices('claude-sonnet-5-5', {}), { input: 2, output: 10 });
  assert.deepEqual(aiPrices('claude-sonnet-5', {}), { input: 2, output: 10 });
  assert.deepEqual(aiPrices('claude-sonnet-5-5', { AI_INPUT_USD_PER_MILLION: '3', AI_OUTPUT_USD_PER_MILLION: '15' }), { input: 3, output: 15 }, 'env overrides');
  assert.deepEqual(aiPrices('claude-sonnet-5-5', { AI_OUTPUT_USD_PER_MILLION: '12' }), { input: 2, output: 12 }, 'each env price overrides on its own');
  assert.deepEqual(aiPrices('claude-sonnet-5-5', { AI_INPUT_USD_PER_MILLION: '', AI_OUTPUT_USD_PER_MILLION: 'abc' }), { input: 2, output: 10 }, 'blank or junk env falls back');
  assert.equal(aiPrices('claude-unknown-model', {}), null, 'no default and no env: calls stay off, never priced at another model');
  assert.deepEqual(aiPrices('claude-unknown-model', { AI_INPUT_USD_PER_MILLION: '1', AI_OUTPUT_USD_PER_MILLION: '4' }), { input: 1, output: 4 });
  assert.ok(Object.isFrozen(AI_DEFAULT_PRICES));
});
