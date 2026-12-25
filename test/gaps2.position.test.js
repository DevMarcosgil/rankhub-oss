import { browserRequest } from './helpers.js';
// Gap lane 2: Position Tracking potential (G41), rule-based summary + potential competitor (G42),
// rankings-distribution tab, and Sensor SERP-feature occurrence (G49). Handlers are called directly.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { potentialFor, potentialTotals, CTR_CURVE } = await import('../src/engines/ranktrack.js');
const { buildSummary, potentialCompetitor, featureOccurrence } = await import('../src/engines/pt-summary.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}
function ctx({ workspace, project }, input = {}) {
  return { req: { query: {}, method: 'GET' }, user: { id: 1, role: 'owner' }, workspace, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, keyword: '', url: '', competitors: [], location: project.location_code, device: 'desktop', date: '30d', prompt: '', tab: '', run: false, ...input }, dfs: { call: async () => { throw new Error('no paid call expected'); } }, log: { info() {}, error() {} } };
}
const top = (domains) => JSON.stringify(domains.map((d, i) => ({ rank: i + 1, domain: d, url: `https://${d}/` })));

async function seedRanks(s) {
  const mk = async (keyword, vol) => (await q('INSERT INTO keywords (project_id, keyword, location_code, device, tags, volume) VALUES (?, ?, 1017874, "desktop", "money", ?)', [s.project.id, keyword, vol])).insertId;
  const k1 = await mk('roof repair richmond ky', 1000);
  const k2 = await mk('roofer richmond ky', 200);
  const k3 = await mk('metal roof richmond', null);
  const run = (kid, kw, d, pos, url, features, doms) => q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url, serp_features, top10, cost_usd) VALUES (?, ?, ?, ?, 1017874, "desktop", ?, ?, ?, ?, 0.006)', [s.project.id, d, kid, kw, pos, url, JSON.stringify(features), top(doms)]);
  // previous day: rival.example leads, riser.example absent
  await run(k1, 'roof repair richmond ky', day(1), 12, 'https://acmeroofing.example/a', { ai_overview: true }, ['rival.example', 'x.example', 'y.example']);
  await run(k2, 'roofer richmond ky', day(1), 5, 'https://acmeroofing.example/', { local_pack: true }, ['rival.example', 'x.example']);
  await run(k3, 'metal roof richmond', day(1), null, null, {}, ['rival.example']);
  // latest day: riser.example takes #1 and #2 spots
  await run(k1, 'roof repair richmond ky', day(0), 4, 'https://acmeroofing.example/b', { ai_overview: true, local_pack: true }, ['riser.example', 'rival.example', 'x.example', 'acmeroofing.example']);
  await run(k2, 'roofer richmond ky', day(0), 8, 'https://acmeroofing.example/', { local_pack: true, people_also_ask: true }, ['riser.example', 'rival.example']);
  await run(k3, 'metal roof richmond', day(0), 30, 'https://acmeroofing.example/metal', {}, ['rival.example', 'riser.example']);
  return { k1, k2, k3 };
}

test('potentialFor uses the documented CTR curve and never invents volume', () => {
  assert.deepEqual(potentialFor(null, 5), { now: null, at1: null, at3: null, growth1: null, growth3: null });
  const p = potentialFor(1000, 4);
  assert.equal(p.now, 1000 * CTR_CURVE[4]);
  assert.equal(p.at1, 1000 * CTR_CURVE[1]);
  assert.equal(p.at3, 1000 * CTR_CURVE[3]);
  assert.equal(p.growth1, Math.round((1000 * (CTR_CURVE[1] - CTR_CURVE[4])) * 10) / 10);
  assert.equal(potentialFor(1000, 1).growth3, 0, 'already above #3: no #3 growth');
  assert.equal(potentialFor(100, null).now, 0, 'unranked = CTR 0');
  const t = potentialTotals([{ volume: 1000, position: 4 }, { volume: null, position: 2 }]);
  assert.equal(t.withVolume, 1);
  assert.equal(t.withoutVolume, 1);
  assert.equal(t.at1, 280);
});

test('summary is built from numbers only and names the rising competitor', () => {
  const latest = [{ keyword_id: 1, top10: top(['riser.example', 'rival.example', 'me.com']) }, { keyword_id: 2, top10: top(['riser.example']) }];
  const previous = [{ keyword_id: 1, top10: top(['rival.example', 'me.com']) }, { keyword_id: 2, top10: top(['rival.example']) }];
  const pc = potentialCompetitor({ latest, previous, projectDomain: 'me.com' });
  assert.equal(pc.kind, 'rising');
  assert.equal(pc.domain, 'riser.example');
  assert.equal(pc.gain, 20);
  const first = potentialCompetitor({ latest, previous: [], projectDomain: 'me.com' });
  assert.equal(first.kind, 'present', 'one run: most present rival, not a rising one');
  const sum = buildSummary({ rows: [{ keyword: 'a', position: 3, prevPosition: 9, volume: 100, url: 'https://me.com/x', prevUrl: 'https://me.com/x' }], vis: 11, prevVis: 3, prevDate: '2026-09-30', potential: potentialTotals([{ volume: 100, position: 3 }]), latest, previous, projectDomain: 'me.com' });
  assert.match(sum.text, /Visibility rose from 3% to 11% \(\+8 points\)/);
  assert.match(sum.text, /1 keyword improved, 0 declined/);
  assert.match(sum.text, /Biggest gain: "a" \(9 to 3\)/);
  assert.match(sum.text, /Potential competitor: riser\.example/);
  assert.equal(buildSummary({ rows: [] }).text, '', 'no rows, no text');
});

test('position tracking: See potential KPI, potential columns, summary, rankings distribution, competitor callout', async () => {
  const s = await seed();
  await seedRanks(s);
  const get = (input) => getTool('seo/position-tracking').handler(ctx(s, input));
  const ov = await get({});
  assert.equal(ov.state, 'ok');
  assert.equal(ov.tabs.find((t) => t.key === 'rankings').label, 'Rankings distribution');
  const sp = ov.kpis.find((k) => k.label === 'See potential');
  // k1 1000 at #4 -> 280-80 = 200; k2 200 at #8 -> 56-6 = 50; k3 no volume
  assert.equal(sp.value, '+250');
  assert.match(sp.sub, /1 without volume left out/);
  const cols = ov.tables[0].columns.map((c) => c.key);
  for (const c of ['traffic', 'potTraffic', 'potTraffic3', 'potGrowth']) assert.ok(cols.includes(c), c);
  const r1 = ov.tables[0].rows.find((r) => r.keyword === 'roof repair richmond ky');
  assert.equal(r1.potTraffic, 280);
  assert.equal(r1.potGrowth, 200);
  assert.equal(ov.tables[0].rows.find((r) => r.keyword === 'metal roof richmond').potGrowth, null);
  assert.equal(ov.tables[1].title, 'Biggest potential growth (2)');
  assert.equal(ov.tables[1].rows[0].keyword, 'roof repair richmond ky');
  const sum = ov.extra.summary;
  assert.ok(sum.sentences.length >= 4, sum.text);
  assert.match(sum.text, /improved/);
  assert.equal(sum.competitor.domain, 'riser.example');
  assert.equal(sum.competitor.kind, 'rising');

  const rk = await get({ tab: 'rankings' });
  assert.equal(rk.tables[0].rows.length, 3);
  const dist = rk.tables[1];
  assert.equal(dist.title, 'Rankings distribution');
  assert.equal(dist.rows.find((r) => r.bucket === '4-10').keywords, 2);
  assert.equal(dist.rows.find((r) => r.bucket === '4-10').newIn, 1, 'k1 came from 11-20');

  const cp = await get({ tab: 'competitors' });
  assert.equal(cp.kpis[2].label, 'Potential competitor');
  assert.equal(cp.kpis[2].value, 'riser.example');
});

test('rendered pages: summary panel on Position Tracking, SERP features tab on Sensor', async () => {
  const { cookieFrom } = await import('./helpers.js');
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'p@example.com', password: 'longenough123', name: 'P', workspace: 'P Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const project = await one('SELECT * FROM projects');
  await q('DELETE FROM keywords');
  await seedRanks({ project });
  const pt = await app.inject({ method: 'GET', url: `/seo/position-tracking?project=${project.id}`, headers: { cookie } });
  assert.equal(pt.statusCode, 200);
  assert.match(pt.body, /class="panel pt-summary"/);
  assert.match(pt.body, /Potential competitor/);
  assert.match(pt.body, /See potential/);
  assert.match(pt.body, /Rankings distribution/);
  const se = await app.inject({ method: 'GET', url: `/seo/sensor?project=${project.id}&tab=serp-features`, headers: { cookie } });
  assert.equal(se.statusCode, 200);
  assert.match(se.body, /SERP features occurrence/);
});

test('sensor SERP features tab: occurrence % over tracked SERPs with day-over-day change', async () => {
  const s = await seed();
  await seedRanks(s);
  const occ = featureOccurrence(await q('SELECT keyword_id, run_date, serp_features FROM rank_runs'));
  assert.equal(occ.serps, 3);
  assert.equal(occ.rows.find((r) => r.key === 'local_pack').pct, 66.7);
  assert.equal(occ.rows.find((r) => r.key === 'local_pack').prevPct, 33.3);
  assert.equal(occ.rows.find((r) => r.key === 'local_pack').change, 33.4);
  const vm = await getTool('seo/sensor').handler(ctx(s, { tab: 'serp-features' }));
  assert.equal(vm.state, 'ok');
  assert.ok(vm.tabs.some((t) => t.key === 'serp-features'));
  assert.equal(vm.tables[0].rows[0].label, 'Local pack', 'most common first');
  assert.equal(vm.kpis.find((k) => k.label === 'AI Overview').value, '33.3%');
  assert.match(vm.message, /Only 3 SERP/);
  assert.match(vm.computed, /item_types/);
  await q('DELETE FROM rank_runs');
  const empty = await getTool('seo/sensor').handler(ctx(s, { tab: 'serp-features' }));
  assert.equal(empty.state, 'collecting');
});

test('live defect 2026-10-12: the Keywords KPI counts only keywords holding a position, not every checked keyword', async () => {
  const s = await seed();
  const ids = [];
  for (const kw of ['a richmond', 'b richmond', 'c richmond']) ids.push((await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, ?, 1017874, "desktop")', [s.project.id, kw])).insertId);
  // latest run: two keywords not in the top 30 (position null), one at #7
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, top10, cost_usd) VALUES (?, ?, ?, "a richmond", 1017874, "desktop", NULL, "[]", 0.002), (?, ?, ?, "b richmond", 1017874, "desktop", NULL, "[]", 0.002), (?, ?, ?, "c richmond", 1017874, "desktop", 7, "[]", 0.002)', [s.project.id, day(0), ids[0], s.project.id, day(0), ids[1], s.project.id, day(0), ids[2]]);
  const vm = await getTool('seo/position-tracking').handler(ctx(s, {}));
  const k = vm.kpis.find((x) => x.label === 'Keywords');
  assert.equal(k.value, 3);
  assert.match(k.sub, /^1 with a position of 3 checked · (no cap|cap \d+)$/, k.sub);
});
