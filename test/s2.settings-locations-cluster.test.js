// Lane S2 (2026-10-17), pure parts, no DB and no network: per-project rank settings + the cost quote, the location lists
// (verified codes, CSV reader, the free-endpoint guard) and keyword clustering by SERP overlap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rankSettings, cleanRankSettings, quoteChecks, pagesFor, DEPTH_CHOICES, SERP_PAGE_USD, DEFAULT_DEPTH } from '../src/engines/rank-settings.js';
import { clusterBySerp, normUrl, MIN_SHARED_CHOICES } from '../src/engines/serp-cluster.js';
import { LOCATIONS, TOWN_LOCATIONS, locationByCode } from '../src/data/locations.js';
import { parseLocationsCsv, normalizeRows, shortName } from '../src/data/location-list.js';
import { getFree, FREE_GET_PATHS } from '../src/data/dataforseo.js';
import { serpTask } from '../src/jobs/rank_check.js';

const sample = () => fs.readFileSync(new URL('./fixtures/dfs/locations-ky-sample.csv', import.meta.url), 'utf8');

test('settings: a project that never opens the settings keeps today\'s behavior (depth 30, no schedule) and gets ownership tracking', () => {
  const s = rankSettings({ id: 1, settings: null });
  assert.equal(s.depth, 30);
  assert.equal(DEFAULT_DEPTH, 30);
  assert.equal(s.schedule, 'off');
  assert.equal(s.ownership, true);
  assert.equal(s.aioLoad, true);
  assert.deepEqual(s.engines, []);
  assert.equal(rankSettings({ settings: '{}' }, { workspacePlan: 'internal' }).schedule, 'daily', 'the internal plan default is unchanged');
  assert.equal(rankSettings({ settings: JSON.stringify({ rank_schedule: 'weekly' }) }).schedule, 'weekly');
  const custom = rankSettings({ settings: JSON.stringify({ rank_track: { depth: 100, ownership: false, engines: ['bing', 'nope'] } }) });
  assert.equal(custom.depth, 100);
  assert.equal(custom.ownership, false);
  assert.equal(custom.aioLoad, false, 'AI Overview load needs ownership tracking');
  assert.deepEqual(custom.engines, ['bing']);
  assert.equal(rankSettings({ settings: JSON.stringify({ rank_track: { depth: 37 } }) }).depth, 30, 'a depth that is not a choice falls back');
  assert.equal(rankSettings({ settings: '{broken' }).depth, 30);
});

test('settings: the form body is cleaned (last value of a hidden+checkbox pair wins, unknowns fall back, nothing is on by accident)', () => {
  const c = cleanRankSettings({ schedule: 'daily', depth: '50', ownership: ['0', '1'], aio_load: ['0'], engines: ['bing', 'x'] });
  assert.deepEqual(c, { schedule: 'daily', track: { depth: 50, ownership: true, aio_load: false, engines: ['bing'] } });
  const off = cleanRankSettings({ schedule: 'hourly', depth: '9999', ownership: ['0'], aio_load: ['0', '1'] });
  assert.equal(off.schedule, 'off');
  assert.equal(off.track.depth, 30);
  assert.equal(off.track.ownership, false);
  assert.equal(off.track.aio_load, false, 'cannot load the AI Overview without ownership tracking');
  assert.deepEqual(cleanRankSettings({}).track.engines, []);
});

test('cost: SERP pages x $0.002 (vendor price page, 2026-10-17), AI Overview load up to one more page, Bing one more engine', () => {
  assert.equal(SERP_PAGE_USD, 0.002);
  assert.deepEqual(DEPTH_CHOICES, [10, 20, 30, 50, 100]);
  assert.equal(pagesFor(30), 3);
  assert.equal(pagesFor(15), 2);
  const base = rankSettings({ settings: null });
  const q1 = quoteChecks({ ...base, aioLoad: false }, 10);
  assert.equal(q1.perKeywordMin, 0.006);
  assert.equal(q1.perCheckMin, 0.06);
  assert.equal(q1.perCheckMax, 0.06);
  const q2 = quoteChecks(base, 10);
  assert.equal(q2.perKeywordMax, 0.008);
  assert.equal(q2.perCheckMax, 0.08);
  const q3 = quoteChecks({ ...base, engines: ['bing'], schedule: 'daily' }, 10);
  assert.equal(q3.perKeywordMin, 0.012);
  assert.equal(q3.perKeywordMax, 0.014);
  assert.equal(q3.perMonthMin, 3.6);
  assert.equal(q3.perMonthMax, 4.2);
  const q4 = quoteChecks({ ...base, depth: 100, aioLoad: false, schedule: 'weekly' }, 3);
  assert.equal(q4.perKeywordMin, 0.02);
  assert.equal(q4.perCheckMin, 0.06);
  assert.equal(q4.perMonthMin, 0.261);
  assert.equal(quoteChecks(base, 0).perCheckMax, 0);
  assert.ok(q3.lines.some((l) => /Bing/.test(l)) && q3.lines.some((l) => /AI Overview/.test(l)));
});

test('rank task: depth and the AI Overview load flag travel with the check; the default task is unchanged', () => {
  const kw = { keyword: 'roof repair richmond ky', location_code: 1017874, loc_name: '', device: 'desktop' };
  assert.deepEqual(serpTask(kw), { keyword: 'roof repair richmond ky', location_code: 1017874, language_code: 'en', device: 'desktop', os: 'windows', depth: 30 });
  const t = serpTask(kw, { depth: 50, aioLoad: true });
  assert.equal(t.depth, 50);
  assert.equal(t.load_async_ai_overview, true);
  assert.equal('load_async_ai_overview' in serpTask(kw, { depth: 50 }), false);
});

test('locations: every built-in and town code appears in the vendor CSV sample with the same name and type', () => {
  const rows = new Map(parseLocationsCsv(sample()).map((r) => [r.code, r]));
  const squash = (n) => n.replace(/, /g, ',');
  for (const l of [...LOCATIONS, ...TOWN_LOCATIONS]) {
    const r = rows.get(l.code);
    assert.ok(r, `${l.code} ${l.name} must be in the vendor list`);
    assert.equal(squash(l.name), r.name, `${l.code} name`);
    assert.equal(l.type, r.type, `${l.code} type`);
  }
  assert.ok(TOWN_LOCATIONS.length >= 50);
  assert.equal(new Set(TOWN_LOCATIONS.map((l) => l.code)).size, TOWN_LOCATIONS.length, 'no duplicate codes');
  assert.equal(TOWN_LOCATIONS.filter((l) => LOCATIONS.some((b) => b.code === l.code)).length, 0, 'towns do not repeat the project locations');
});

test('locations: the named towns resolve by code but the project / market lists did not change', () => {
  assert.equal(locationByCode(1017698).short, 'Berea KY');
  assert.equal(locationByCode(1017920).short, 'Winchester KY');
  assert.equal(locationByCode(1017852).short, 'Nicholasville KY');
  assert.equal(locationByCode(1017874).short, 'Richmond KY');
  assert.equal(locationByCode(999999999), null);
  assert.equal(LOCATIONS.length, 7, 'LOCATIONS (project list, Local Search Volume markets) is unchanged');
});

test('locations CSV: quoted names with commas, ZIP rows, bad rows dropped', () => {
  const rows = parseLocationsCsv(sample());
  const zip = rows.find((r) => r.code === 9014308);
  assert.equal(zip.name, '40475,Kentucky,United States');
  assert.equal(zip.type, 'Postal Code');
  assert.equal(zip.parent, 21150);
  assert.equal(rows.find((r) => r.code === 2840).parent, null);
  assert.equal(shortName(zip.name), 'ZIP 40475');
  assert.equal(shortName('Berea,Kentucky,United States'), 'Berea KY');
  assert.equal(shortName('Clark County,Kentucky,United States'), 'Clark County KY');
  assert.equal(shortName('Kentucky,United States'), 'Kentucky');
  assert.throws(() => parseLocationsCsv('a,b\n1,2\n'), /Not a DataForSEO locations CSV/);
  assert.deepEqual(normalizeRows([{ location_code: 'x', location_name: 'n' }, { location_code: 5, location_name: '' }, null]), []);
});

test('free GET guard: only the allow-listed list paths, a reported charge is refused, credentials are required without a seam', async () => {
  assert.ok(FREE_GET_PATHS.test('serp/google/locations'));
  assert.ok(FREE_GET_PATHS.test('serp/bing/locations/us'));
  assert.ok(!FREE_GET_PATHS.test('serp/google/organic/live/advanced'));
  assert.ok(!FREE_GET_PATHS.test('serp/google/locations/us/extra'));
  await assert.rejects(() => getFree('serp/google/organic/live/advanced', { http: async () => ({}) }), (e) => e.code === 'not_free');
  const ok = await getFree('/serp/google/locations/us/', { http: async (p) => { assert.equal(p, 'serp/google/locations/us'); return { status_code: 20000, cost: 0, tasks: [{ cost: 0, result: [{ location_code: 1, location_name: 'x' }] }] }; } });
  assert.equal(ok.cost, 0);
  assert.equal(ok.result.length, 1);
  await assert.rejects(() => getFree('serp/google/locations', { http: async () => ({ status_code: 20000, cost: 0.01, tasks: [{ cost: 0.01, result: [] }] }) }), (e) => e.code === 'not_free');
  await assert.rejects(() => getFree('serp/google/locations', { http: async () => ({ status_code: 40000, status_message: 'x', tasks: [] }) }), /40000/);
  const saved = [process.env.DATAFORSEO_LOGIN, process.env.DATAFORSEO_PASSWORD];
  delete process.env.DATAFORSEO_LOGIN; delete process.env.DATAFORSEO_PASSWORD;
  try { await assert.rejects(() => getFree('serp/google/locations'), (e) => e.code === 'needs_credentials'); } finally { if (saved[0]) process.env.DATAFORSEO_LOGIN = saved[0]; if (saved[1]) process.env.DATAFORSEO_PASSWORD = saved[1]; }
});

const run = (id, keyword, urls, extra = {}) => ({ keyword_id: id, keyword, location_code: 1017874, loc_name: '', device: 'desktop', position: id, top10: JSON.stringify(urls.map((u, i) => ({ rank: i + 1, domain: new URL(u).hostname, url: u }))), ...extra });
const U = (n) => `https://site${n}.example/page`;

test('clusters: keywords whose top-10 share enough URLs group under the highest-volume head; no chaining; other SERPs are not mixed in', () => {
  const rows = [
    run(1, 'roof repair richmond ky', [U(1), U(2), U(3), U(4), U(5), U(6), U(7), U(8), U(9), U(10)]),
    run(2, 'richmond ky roof repair', [U(1), U(2), U(3), U(4), U(11), U(12), U(13), U(14), U(15), U(16)]),
    run(3, 'roofer richmond', [U(4), U(11), U(12), U(13), U(20), U(21), U(22), U(23), U(24), U(25)]),
    run(4, 'metal roofing cost', [U(30), U(31), U(32), U(33), U(34), U(35), U(36), U(37), U(38), U(39)]),
    run(5, 'roof repair richmond ky', [U(1), U(2), U(3), U(4), U(5), U(6), U(7), U(8), U(9), U(10)], { device: 'mobile', location_code: 1017874 }),
  ];
  const vol = new Map([[1, 500], [2, 300], [3, 100], [4, 50], [5, 500]]);
  const res = clusterBySerp(rows, { minShared: 3, volumeById: vol });
  assert.equal(res.clusters.length, 1);
  const c = res.clusters[0];
  assert.equal(c.head.keyword, 'roof repair richmond ky');
  assert.deepEqual(c.members.map((m) => m.keyword), ['richmond ky roof repair']);
  assert.equal(c.members[0].shared, 4);
  assert.equal(c.volume, 800);
  assert.deepEqual(res.singles.map((s) => s.keyword).sort(), ['metal roofing cost', 'roof repair richmond ky', 'roofer richmond'], '#3 shares only 1 URL with the head (no chaining through #2); the mobile SERP is its own group');
  const loose = clusterBySerp(rows, { minShared: 2, volumeById: vol });
  assert.equal(loose.clusters[0].keywords, 2, '#3 still shares just one URL with the head');
  assert.deepEqual(MIN_SHARED_CHOICES, [2, 3, 4, 5]);
  assert.equal(clusterBySerp(rows, { minShared: 99, volumeById: vol }).minShared, 3, 'an unknown threshold falls back');
});

test('clusters: rows without a stored top-10 are counted, not guessed; URL compare ignores scheme, www, query and trailing slash', () => {
  const res = clusterBySerp([run(1, 'a', [U(1), U(2), U(3)]), { keyword_id: 2, keyword: 'b', top10: null, location_code: 1, device: 'desktop' }, { keyword_id: 3, keyword: 'c', top10: '[]', location_code: 1, device: 'desktop' }], {});
  assert.equal(res.withoutSerp, 2);
  assert.equal(res.compared, 1);
  assert.equal(normUrl('HTTPS://www.Example.com/Page/?utm=1#x'), 'example.com/page');
  assert.doesNotThrow(() => clusterBySerp(null));
});
