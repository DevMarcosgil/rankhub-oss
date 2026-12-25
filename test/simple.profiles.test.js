// test/simple.profiles.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { getProfile, saveProfile, applyKeywords, scheduleMapChecks, plannedMapChecks, weeklyMapCost } = await import('../src/simple/profiles.js');
const { buildKeywordSet } = await import('../src/simple/keywords.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function seed(plan = 'pro') {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w", ?)', [plan]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code, settings) VALUES (?, "CRR", "acmeroofing.example", 1017874, "{}")', [ws.insertId]);
  return { workspace: await one('SELECT * FROM workspaces WHERE id = ?', [ws.insertId]), project: await one('SELECT * FROM projects WHERE id = ?', [p.insertId]) };
}

test('saveProfile / getProfile round-trip JSON arrays', async () => {
  const { project } = await seed();
  assert.equal(await getProfile(project.id), null);
  await saveProfile(project.id, { services: ['roof repair'], towns: ['Richmond'], rivals: ['bluegrassroofing.com'] });
  const p = await getProfile(project.id);
  assert.deepEqual(p.services, ['roof repair']);
  assert.deepEqual(p.rivals, ['bluegrassroofing.com']);
  await saveProfile(project.id, { services: ['roof repair', 'gutters'], towns: ['Richmond'], rivals: [] });
  assert.equal((await getProfile(project.id)).services.length, 2);
});

test('applyKeywords inserts core keywords once, queues one rank_check, respects the plan cap, and creates no map schedule', async () => {
  const { project, workspace } = await seed('pro');
  const { rows } = buildKeywordSet({ services: ['roof repair', 'gutters'], towns: ['Richmond', 'Lexington'], fallbackCode: 1017874 });
  const r1 = await applyKeywords({ project, workspace, rows });
  assert.equal(r1.inserted, 12);
  assert.equal(r1.capped, 0);
  const r2 = await applyKeywords({ project, workspace, rows });
  assert.equal(r2.inserted, 0, 'idempotent');
  assert.equal((await one('SELECT COUNT(*) n FROM keywords WHERE project_id = ? AND tags = "core"', [project.id])).n, 12);
  assert.equal((await one('SELECT COUNT(*) n FROM jobs WHERE type = "rank_check"')).n, 1);
  // Weekly grids spend money: applyKeywords never creates them (only scheduleMapChecks, owner-confirmed).
  assert.equal(Number((await one('SELECT COUNT(*) n FROM map_rank_schedules')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "map_rank_schedule"')).n), 0);
});

test('scheduleMapChecks creates up to 10 grids the Map Rank way: priced, created_by, next_run_at set, one queued job each; idempotent', async () => {
  const { project, workspace } = await seed('pro');
  const { rows } = buildKeywordSet({ services: ['roof repair', 'gutters'], towns: ['Richmond', 'Lexington'], fallbackCode: 1017874 });
  await applyKeywords({ project, workspace, rows });
  const planned = await plannedMapChecks(project);
  assert.equal(planned.length, 10);
  assert.ok(weeklyMapCost(planned) > 0);
  const ids = await scheduleMapChecks({ project, workspace, userId: 77 });
  assert.equal(ids.length, 10);
  const sched = await q('SELECT * FROM map_rank_schedules WHERE project_id = ?', [project.id]);
  assert.equal(sched.length, 10);
  // "near me" in two towns is two grids, each on its own town centre.
  assert.equal(sched.filter((s) => s.keyword === 'roof repair near me').length, 2);
  assert.ok(sched.some((s) => s.keyword === 'roof repair lexington ky' && Number(s.lat) === 38.0406));
  assert.ok(sched.some((s) => s.keyword === 'roof repair richmond ky' && Number(s.lat) === 37.7479));
  assert.ok(sched.every((s) => s.grid_n === 5 && Number(s.radius_km) === 2 && s.frequency === 'weekly' && s.active === 1));
  assert.ok(sched.every((s) => Number(s.est_cost) > 0 && s.created_by === 77 && s.next_run_at != null), 'priced, attributed, due');
  const jobs = await q('SELECT payload FROM jobs WHERE type = "map_rank_schedule"');
  assert.equal(jobs.length, 10, 'one queued run per schedule');
  const ids2 = jobs.map((j) => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload).scheduleId).sort((a, b) => a - b);
  assert.deepEqual(ids2, [...ids].sort((a, b) => a - b));
  assert.deepEqual(await scheduleMapChecks({ project, workspace, userId: 77 }), [], 'second call schedules nothing');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "map_rank_schedule"')).n), 10);
});

test('applyKeywords on the free plan stops at 10 keywords and reports the cap', async () => {
  const { project, workspace } = await seed('free');
  const { rows } = buildKeywordSet({ services: ['roof repair', 'gutters'], towns: ['Richmond', 'Lexington'], fallbackCode: 1017874 });
  const r = await applyKeywords({ project, workspace, rows });
  assert.equal(r.inserted, 10);
  assert.equal(r.capped, 2);
});
