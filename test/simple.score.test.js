import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { bestPosition, localRankScore, rivalScore, whoIsFirst, loadRankRows } from '../src/simple/score.js';

// The DB set-up comes before any test is declared: with it after the pure tests, the runner finished the file
// before the top-level await returned and the DB test never ran (3 of 4 tests, exit 0).
const ok = await dbAvailable();
const { q } = await import('../src/db.js');
before(() => { if (!ok) throw new Error('test DB unavailable'); });
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const row = (o, m, top10 = []) => ({ keyword_id: 1, keyword: 'k', location_code: 1017874, organic: o, map: m, top10 });

test('bestPosition takes whichever exists and the lower of two', () => {
  assert.equal(bestPosition({ organic: 7, map: null }), 7);
  assert.equal(bestPosition({ organic: null, map: 2 }), 2);
  assert.equal(bestPosition({ organic: 9, map: 3 }), 3);
  assert.equal(bestPosition({ organic: null, map: null }), null);
});

test('score is the share of checked keywords in the top 3; null when nothing has a position', () => {
  assert.deepEqual(localRankScore([row(1, null), row(null, 2), row(8, 12), row(null, null)]), { score: 67, top3: 2, top10: 3, checked: 3, total: 4 });
  assert.equal(localRankScore([row(null, null)]).score, null);
  assert.equal(localRankScore([]).score, null);
});

test('rivalScore uses the rival rank in top10 and never counts us; whoIsFirst skips our own domain', () => {
  const top = [{ rank: 1, domain: 'acmeroofing.example' }, { rank: 2, domain: 'rival.com' }, { rank: 3, domain: 'other.com' }];
  const rows = [row(1, null, top), row(5, null, [{ rank: 1, domain: 'rival.com' }])];
  assert.equal(rivalScore(rows, 'rival.com'), 100);
  assert.equal(rivalScore(rows, 'nobody.com'), 0);
  assert.equal(rivalScore([row(null, null, [])], 'rival.com'), null);
  assert.deepEqual(whoIsFirst(rows[0], 'acmeroofing.example'), { domain: 'rival.com', url: undefined });
  assert.equal(whoIsFirst(row(null, null, []), 'x.com'), null);
});

test('loadRankRows joins the latest organic run and the centre map cell per core keyword, and respects weeksBack', async () => {
  await q('INSERT INTO keywords (id, project_id, keyword, location_code, device, tags) VALUES (1, 9, "roof repair richmond ky", 1017874, "mobile", "core"), (2, 9, "gutters richmond ky", 1017874, "mobile", "core"), (3, 9, "brand", 1017874, "mobile", "starter")');
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, top10) VALUES (9, "2026-09-20", 1, "roof repair richmond ky", 9, "[]"), (9, "2026-10-03", 1, "roof repair richmond ky", 4, ?)', [JSON.stringify([{ rank: 1, domain: 'rival.com' }])]);
  const cells = Array.from({ length: 9 }, (_, i) => ({ row: Math.floor(i / 3), col: i % 3, position: i === 4 ? 2 : null }));
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, run_at) VALUES (9, "Roof Repair Richmond KY", ?, "2026-10-02 12:00:00")', [JSON.stringify({ n: 3, cells })]);
  const rows = await loadRankRows(9, { asOf: new Date('2026-10-04T00:00:00Z') });
  assert.equal(rows.length, 2);
  const rr = rows.find((r) => r.keyword_id === 1);
  assert.equal(rr.organic, 4); assert.equal(rr.map, 2); assert.equal(rr.top10[0].domain, 'rival.com');
  assert.equal(rows.find((r) => r.keyword_id === 2).organic, null);
  const old = await loadRankRows(9, { asOf: new Date('2026-10-04T00:00:00Z'), weeksBack: 1 });
  assert.equal(old.find((r) => r.keyword_id === 1).organic, 9);
  assert.equal(old.find((r) => r.keyword_id === 1).map, null);
});

test('score denominator counts checked-but-unranked keywords (a stored run with no position, or a map grid that found nothing)', () => {
  const unranked = { ...row(null, null), run_date: '2026-10-03' };
  const mapMiss = { ...row(null, null), map_checked: true };
  assert.deepEqual(localRankScore([row(2, null), unranked, mapMiss, row(null, null)]), { score: 33, top3: 1, top10: 1, checked: 3, total: 4 });
});

test('loadRankRows matches the map grid by phrase AND town, never another town\'s grid for the same phrase', async () => {
  await q('INSERT INTO projects (id, workspace_id, name, domain, location_code) VALUES (19, 1, "B", "b.example", 1017874)');
  await q('INSERT INTO keywords (id, project_id, keyword, location_code, device, tags) VALUES (11, 19, "roof repair near me", 1017874, "mobile", "core"), (12, 19, "roof repair near me", 1017818, "mobile", "core"), (13, 19, "roof repair near me", 1017825, "mobile", "core")');
  const g = (pos, lat, lon) => JSON.stringify({ n: 3, center: { lat, lon }, cells: Array.from({ length: 9 }, (_, i) => ({ row: Math.floor(i / 3), col: i % 3, position: i === 4 ? pos : null })) });
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, run_at) VALUES (19, "roof repair near me", ?, "2026-10-01 12:00:00"), (19, "roof repair near me", ?, "2026-10-02 12:00:00")', [g(2, 37.7479, -84.2947), g(9, 38.0406, -84.5037)]);
  const rows = await loadRankRows(19, { asOf: new Date('2026-10-04T00:00:00Z') });
  const by = Object.fromEntries(rows.map((r) => [r.keyword_id, r]));
  assert.equal(by[11].map, 2, 'Richmond keyword takes the Richmond grid, not the newer Lexington one');
  assert.equal(by[12].map, 9, 'Lexington keyword takes the Lexington grid');
  assert.equal(by[13].map, null, 'Louisville has no grid of its own');
  assert.equal(by[13].map_checked, false, 'and is not counted as checked by another town\'s grid');
  assert.equal(by[11].map_checked, true);
});
