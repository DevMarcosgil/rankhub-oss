// Lane S2 (2026-10-17), database parts: the rank_check job stores AI Overview citation and local-pack slot from the
// advanced SERP result (the vendor's own documented example is the fixture), writes in-app change alerts, honors the
// per-project settings (depth, ownership off, Bing), and the Position Tracking tabs, settings save and location picker
// answer from stored data. DataForSEO is replaced by a fake `call`; no network, no spend.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
await import('../src/jobs/index.js');
const { enqueue, tick } = await import('../src/jobs.js');
const { q, one } = await import('../src/db.js');
const { rankCheckDeps, SERP_DEPTH } = await import('../src/jobs/rank_check.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
await import('../src/tools/index.js');
const loc = await import('../src/data/location-list.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const fx = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/dfs/${name}`, import.meta.url), 'utf8'));
const DOC = () => fx('serp-google-organic-advanced.doc.json').tasks[0].result[0];
const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const clone = (o) => JSON.parse(JSON.stringify(o));
const OWNER = { kind: 'session', user: { role: 'owner', ui_mode: 'advanced' } };
// Relative dates: Position Tracking (date: '30d') and /pr/alerts (30 days) filter with DATE_SUB(CURDATE(), INTERVAL n DAY), so fixed 2026-10-15/16 dates aged out after 30 days.
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

async function seed({ settings = null } = {}) {
  const w = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-s2", "internal")');
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code, settings) VALUES (?, "The Signal Pub", "autoevolution.com", 1017874, ?)', [w.insertId, settings ? JSON.stringify(settings) : null]);
  const k1 = await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "flight ticket new york san francisco", 1017874, "desktop", 500)', [p.insertId]);
  const k2 = await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "roof repair richmond ky", 1017874, "desktop", 300)', [p.insertId]);
  const project = await one('SELECT * FROM projects WHERE id = ?', [p.insertId]);
  return { workspaceId: w.insertId, projectId: p.insertId, project, workspace: { id: w.insertId, plan: 'internal' }, k1: k1.insertId, k2: k2.insertId };
}

async function runDay(s, runDate, result, { endpointLog } = {}) {
  rankCheckDeps.call = async (endpoint, task, opts) => {
    endpointLog?.push({ endpoint, task, opts });
    const r = typeof result === 'function' ? result(endpoint, task) : result;
    return { result: [r], cost: 0.01, cached: false, fetchedAt: new Date() };
  };
  const id = await enqueue('rank_check', { key: `rank:${s.projectId}:${runDate}`, projectId: s.projectId, runDate }, { workspaceId: s.workspaceId, dedupe: true });
  for (let i = 0; i < 15; i++) {
    await tick({ budgetMs: 20000 });
    const row = await one('SELECT state, last_error, result FROM jobs WHERE id = ?', [id]);
    if (row.state === 'done' || row.state === 'failed') { assert.equal(row.state, 'done', row.last_error); return pj(row.result); }
  }
  throw new Error('job did not finish');
}

const ctx = (s, input = {}, query = {}, method, auth = OWNER) => ({ req: { query, method, auth }, user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], dfs: { isConfigured: () => true }, input });

test('default check: advanced endpoint + AI Overview load; AI Overview citation and pack slot are stored from the documented example', async () => {
  const s = await seed();
  const log = [];
  const res = await runDay(s, '2026-10-15', DOC(), { endpointLog: log });
  assert.equal(log[0].endpoint, 'serp/google/organic/live/advanced');
  assert.equal(log[0].task.load_async_ai_overview, true);
  assert.equal(log[0].task.depth, SERP_DEPTH);
  assert.equal(res.checked, 2);
  const row = await one('SELECT * FROM rank_runs WHERE keyword_id = ?', [s.k1]);
  assert.equal(Number(row.aio_cited), 1, 'autoevolution.com is a source in the documented AI Overview');
  assert.equal(Number(row.pack_position), 1, 'The Signal Pub holds slot 1 in the documented local pack');
  const own = pj(row.own_serp);
  assert.equal(own.aio.cited, true);
  assert.equal(own.aio.our_rank, 1);
  assert.equal(own.pack.slots[0].title, 'The Signal Pub');
  const f = pj(row.serp_features);
  assert.equal(f.ai_overview, true);
  assert.equal(f.local_pack, true);
});

test('a later check that loses the citation and the slot writes in-app alerts (no email); a same-day rerun does not duplicate them', async () => {
  const s = await seed();
  await runDay(s, '2026-10-15', DOC());
  const lost = clone(DOC());
  const aio = lost.items.find((i) => i.type === 'ai_overview');
  aio.references = [{ type: 'ai_overview_reference', domain: 'www.example.org', url: 'https://www.example.org/x', title: 't' }];
  aio.items = aio.items.map((e) => ({ ...e, references: e.references ? [{ type: 'ai_overview_reference', domain: 'www.example.org', url: 'https://www.example.org/x' }] : e.references, links: [] }));
  lost.items.find((i) => i.type === 'local_pack').title = 'Some Other Pub';
  const res = await runDay(s, '2026-10-16', lost);
  // two tracked keywords get the same fake SERP, so each change is written twice
  assert.match(res.featureAlerts, /4 feature alert row/);
  const rows = await q('SELECT keyword_id, kind, from_val, to_val, run_date, base_date, workspace_id FROM rank_feature_alerts WHERE project_id = ? ORDER BY kind, keyword_id', [s.projectId]);
  assert.deepEqual(rows.map((r) => `${r.kind}:${r.from_val}>${r.to_val}`), ['aio_lost:1>0', 'aio_lost:1>0', 'pack_lost:1>0', 'pack_lost:1>0']);
  assert.equal(Number(rows[0].workspace_id), s.workspaceId);
  assert.equal(String(rows[0].base_date instanceof Date ? rows[0].base_date.toISOString() : rows[0].base_date).slice(0, 10), '2026-10-15');
  // rerun the same day with the same data: still four rows
  await q('DELETE FROM jobs');
  await runDay(s, '2026-10-16', lost);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM rank_feature_alerts WHERE project_id = ?', [s.projectId])).n), 4);
  // back to cited: gained rows for the next day
  const back = await runDay(s, '2026-10-17', DOC());
  assert.match(back.featureAlerts, /4 feature alert row/);
  const gained = await q('SELECT kind FROM rank_feature_alerts WHERE project_id = ? AND run_date = "2026-10-17" ORDER BY kind', [s.projectId]);
  assert.deepEqual(gained.map((r) => r.kind), ['aio_gained', 'aio_gained', 'pack_gained', 'pack_gained']);
  // alerts off for the project: nothing is written
  await q('INSERT INTO rank_alert_rules (project_id, workspace_id, enabled) VALUES (?, ?, 0)', [s.projectId, s.workspaceId]);
  const off = await runDay(s, '2026-10-18', lost);
  assert.equal(off.featureAlerts, 'alerts off for this project');
});

test('ownership off: the regular endpoint as before, no load flag, nothing measured (NULL, not 0)', async () => {
  const s = await seed({ settings: { rank_track: { ownership: false, depth: 50 } } });
  const log = [];
  await runDay(s, '2026-10-15', DOC(), { endpointLog: log });
  assert.equal(log[0].endpoint, 'serp/google/organic/live/regular');
  assert.equal(log[0].task.depth, 50);
  assert.equal('load_async_ai_overview' in log[0].task, false);
  const row = await one('SELECT aio_cited, pack_position, own_serp FROM rank_runs WHERE keyword_id = ?', [s.k1]);
  assert.equal(row.aio_cited, null);
  assert.equal(row.pack_position, null);
  assert.equal(row.own_serp, null);
});

test('an AI Overview that was flagged but not loaded stores NULL (unknown), never 0', async () => {
  const s = await seed();
  const r = clone(DOC());
  r.items = r.items.filter((i) => i.type !== 'ai_overview');
  await runDay(s, '2026-10-15', r);
  const row = await one('SELECT aio_cited, pack_position FROM rank_runs WHERE keyword_id = ?', [s.k1]);
  assert.equal(row.aio_cited, null);
  assert.equal(Number(row.pack_position), 1);
});

test('Bing on: a second call per keyword into rank_engine_runs; Google rows are untouched', async () => {
  const s = await seed({ settings: { rank_track: { engines: ['bing'] } } });
  const log = [];
  const res = await runDay(s, '2026-10-15', DOC(), { endpointLog: log });
  assert.deepEqual(log.map((c) => c.endpoint), ['serp/google/organic/live/advanced', 'serp/bing/organic/live/advanced', 'serp/google/organic/live/advanced', 'serp/bing/organic/live/advanced']);
  assert.equal('load_async_ai_overview' in log[1].task, false, 'the Bing task does not send the Google-only flag');
  assert.equal(res.bing, 2);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM rank_runs WHERE project_id = ?', [s.projectId])).n), 2);
  const e = await one('SELECT * FROM rank_engine_runs WHERE keyword_id = ? AND engine = "bing"', [s.k1]);
  assert.equal(Number(e.workspace_id), s.workspaceId);
  assert.equal(Number(e.aio_cited), 1);
  assert.equal(Number(e.pack_position), 1);
  assert.equal(Number(e.cost_usd), 0.01);
  assert.equal(res.cost, 0.04);
});

test('Position Tracking tabs: ownership, clusters, other engines and settings answer from stored data', async () => {
  const s = await seed({ settings: { rank_track: { engines: ['bing'] } } });
  const doc = DOC();
  await runDay(s, daysAgo(2), doc);
  const pt = getTool('seo/position-tracking');
  const own = await pt.handler(ctx(s, { tab: 'ownership', date: '30d' }));
  assert.equal(own.state, 'ok', own.message);
  assert.equal(own.kpis[1].value, '2 of 2', 'the AI Overview cites us in both stored SERPs');
  assert.equal(own.kpis[3].value, '2 of 2');
  const t = own.tables[0].rows[0];
  assert.equal(t.aio, 'cited');
  assert.equal(t.pack, '#1');
  assert.ok(own.charts[0].datasets[0].data.some((v) => v === 100));
  const eng = await pt.handler(ctx(s, { tab: 'engines', date: '30d' }));
  assert.equal(eng.tables[0].rows.length, 2);
  assert.equal(eng.tables[0].rows[0].engine, 'Bing');
  const cl = await pt.handler(ctx(s, { tab: 'clusters', date: '30d' }, { project: s.projectId }));
  assert.ok(cl.tables.length === 2 && cl.kpis[0].label === 'Clusters');
  assert.equal(cl.clusters, undefined);
  const set = await pt.handler(ctx(s, { tab: 'settings', date: '30d' }));
  assert.equal(set.extra.settingsPanel.settings.engines[0], 'bing');
  assert.equal(set.extra.settingsPanel.quote.lines.length, 3);
  // the rankings table says cited / not cited / #slot
  const rk = await pt.handler(ctx(s, { tab: 'rankings', date: '30d' }));
  const row = rk.tables[0].rows.find((r) => r.keyword === 'flight ticket new york san francisco');
  assert.equal(row.ai, 'cited');
  assert.equal(row.local, '#1');
});

test('settings are saved per project by POST only, with a confirmation when a schedule is turned on, scoped to the workspace', async () => {
  const s = await seed();
  const pt = getTool('seo/position-tracking');
  const body = { action: 'save-settings', schedule: 'weekly', depth: '50', ownership: ['0', '1'], aio_load: ['0', '1'], engines: 'bing' };
  let vm = await pt.handler(ctx(s, {}, body, 'POST'));
  assert.match(vm.message, /confirm/, 'a schedule needs the confirmation');
  assert.equal((await one('SELECT settings FROM projects WHERE id = ?', [s.projectId])).settings, null);
  vm = await pt.handler(ctx(s, {}, { ...body, confirm: 'yes' }, 'POST'));
  assert.match(vm.message, /Saved: schedule weekly, depth 50/);
  const saved = pj((await one('SELECT settings FROM projects WHERE id = ?', [s.projectId])).settings);
  assert.equal(saved.rank_schedule, 'weekly');
  assert.deepEqual(saved.rank_track, { depth: 50, ownership: true, aio_load: true, engines: ['bing'] });
  // a viewer cannot change it, and a GET never does
  vm = await pt.handler(ctx(s, {}, { ...body, confirm: 'yes', schedule: 'daily' }, 'POST', { kind: 'session', user: { role: 'viewer' } }));
  assert.match(vm.message, /cannot change/);
  await pt.handler(ctx(s, {}, { ...body, confirm: 'yes', schedule: 'daily' }, 'GET'));
  assert.equal(pj((await one('SELECT settings FROM projects WHERE id = ?', [s.projectId])).settings).rank_schedule, 'weekly');
  // the daily scheduler follows the saved schedule
  const { enqueueDaily } = await import('../src/jobs/schedule.js');
  const monday = '2026-10-19';
  assert.equal((await enqueueDaily({ date: monday })).enqueued, 1);
  assert.equal((await enqueueDaily({ date: '2026-10-20' })).enqueued, 0, 'weekly runs on Mondays only');
  // a depth the page does not offer falls back to the default instead of being stored
  await pt.handler(ctx(s, {}, { action: 'save-settings', schedule: 'off', depth: '77', ownership: '1' }, 'POST'));
  assert.equal(pj((await one('SELECT settings FROM projects WHERE id = ?', [s.projectId])).settings).rank_track.depth, 30);
});

test('check button price follows the settings (depth, AI Overview load, Bing)', async () => {
  const s = await seed({ settings: { rank_track: { depth: 100, engines: ['bing'] } } });
  const vm = await getTool('seo/position-tracking').handler(ctx(s, {}, {}));
  const act = vm.actions.find((a) => /Check rankings now/.test(a.label));
  // 2 keywords x (10 pages x 0.002 + Bing 10 x 0.002) = 0.08, up to 0.084 with the AI Overview load
  assert.match(act.label, /about \$0\.08, up to \$0\.084 with the AI Overview load for 2 keywords/);
});

test('location picker: the built-in verified list answers before the vendor list is loaded; the loaded list adds ZIPs; unverified codes are never used', async () => {
  const s = await seed();
  const pt = getTool('seo/position-tracking');
  let vm = await pt.handler(ctx(s, {}, { loc_q: 'berea' }));
  assert.equal(vm.extra.picker.result.source, 'built-in');
  assert.ok(vm.extra.picker.result.rows.some((r) => r.code === 1017698 && r.type === 'City'));
  // the free vendor list into the cache (test seam), then ZIP search
  const csv = fs.readFileSync(new URL('./fixtures/dfs/locations-ky-sample.csv', import.meta.url), 'utf8');
  assert.ok(await loc.saveRows('google', loc.parseLocationsCsv(csv)) > 50);
  vm = await pt.handler(ctx(s, {}, { loc_q: '40475' }));
  assert.equal(vm.extra.picker.result.source, 'DataForSEO list');
  assert.equal(vm.extra.picker.result.rows[0].code, 9014308);
  assert.equal(vm.extra.picker.status.count > 50, true);
  // adding: a picked verified code becomes a keyword at that code; an unknown code is dropped
  const body = { action: 'add-locations', keywords: 'roof repair', dfsloc: ['9014308', '1017698', '999999991'], device: 'desktop' };
  vm = await pt.handler(ctx(s, {}, body, 'POST'));
  assert.match(vm.message || '', /Added 2 keyword x location pairs/);
  const added = await q('SELECT location_code, loc_name FROM keywords WHERE project_id = ? AND keyword = "roof repair" ORDER BY location_code', [s.projectId]);
  assert.deepEqual(added.map((r) => Number(r.location_code)), [1017698, 9014308]);
  assert.ok(added.every((r) => r.loc_name === ''));
  // the code from the cached list gets a readable name on the page
  const page = await pt.handler(ctx(s, { date: '30d' }, {}));
  assert.ok(page.tables[0].rows.some((r) => r.location === 'ZIP 40475'), page.tables[0].rows.map((r) => r.location).join('|'));
  assert.ok(page.tables[0].rows.some((r) => r.location === 'Berea KY'));
  // search needs two letters; garbage is safe
  vm = await pt.handler(ctx(s, {}, { loc_q: '%' }));
  assert.equal(vm.extra.picker.result.rows.length, 0);
});

test('refresh of the location list: free GET, stored in dfs_locations, idempotent; a charge or missing login is refused', async () => {
  const rows = [{ location_code: 9014308, location_name: '40475,Kentucky,United States', location_code_parent: 21150, country_iso_code: 'US', location_type: 'Postal Code' }, { location_code: 1017698, location_name: 'Berea,Kentucky,United States', location_code_parent: 21150, country_iso_code: 'US', location_type: 'City' }];
  const http = async () => ({ status_code: 20000, cost: 0, tasks: [{ status_code: 20000, cost: 0, result: rows }] });
  const a = await loc.refreshLocations({ engine: 'google', country: 'us', http });
  assert.equal(a.saved, 2);
  await loc.refreshLocations({ engine: 'google', country: 'us', http });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM dfs_locations WHERE engine = "google"')).n), 2);
  assert.equal((await loc.listStatus('google', 'US')).count, 2);
  assert.equal((await loc.resolveLocation(9014308)).type, 'Postal Code');
  assert.equal(await loc.resolveLocation(424242424), null);
  const labels = await loc.labelsFor([9014308, 1017698, 1017874]);
  assert.equal(labels.get(9014308), 'ZIP 40475');
  assert.equal(labels.get(1017874), 'Richmond KY');
  await assert.rejects(() => loc.refreshLocations({ engine: 'google', country: 'us', http: async () => ({ status_code: 20000, cost: 0.5, tasks: [{ cost: 0.5, result: rows }] }) }), (e) => e.code === 'not_free');
  await assert.rejects(() => loc.refreshLocations({ engine: 'yahoo' }), /unknown engine/);
  await assert.rejects(() => loc.refreshLocations({ engine: 'google', country: 'usa' }), /two-letter/);
});

test('/pr/alerts lists the AI Overview and local pack changes under their own table', async () => {
  const s = await seed();
  await runDay(s, daysAgo(2), DOC());
  const lost = clone(DOC());
  lost.items.find((i) => i.type === 'local_pack').title = 'Some Other Pub';
  await runDay(s, daysAgo(1), lost);
  const vm = await getTool('pr/alerts').handler({ req: { query: {}, auth: OWNER }, user: { id: 1 }, workspace: s.workspace, project: s.project, plan: PLANS.internal });
  const t = vm.tables.find((x) => /^AI Overview and local pack/.test(x.title));
  assert.ok(t, vm.tables.map((x) => x.title).join('|'));
  assert.equal(t.rows.length, 2, 'only the pack changed, once per tracked keyword');
  assert.ok(t.rows.every((r) => r.what === 'Dropped out of the local pack'));
});
