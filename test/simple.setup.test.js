// test/simple.setup.test.js — the three-question setup (plan 1 Task 6, spec 2026-10-04-simple-mode §4).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } from './helpers.js';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'su@example.com', password: 'longenough123', name: 'S', workspace: 'Setup Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  return createBrowser(app, { cookie });
}

test('a project with no profile is sent from /seo to setup step 1; the three steps save a profile and generate core keywords', async () => {
  const b = await owner();
  let res = await b.get('/seo');
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /^\/simple\/setup/);
  res = await b.get('/simple/setup?step=1');
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /What do you do\?/);
  assert.match(res.body, /roof repair/i);
  assert.match(res.body, /Step 1 of 3/);
  res = await b.post('/simple/setup/1', { services: ['roof repair', 'gutters'], other: '' });
  assert.equal(res.statusCode, 302);
  res = await b.get('/simple/setup?step=2');
  assert.match(res.body, /Where\?/);
  assert.match(res.body, /value="Richmond"[^>]*checked/);
  // Two known towns: the plain form carries the town and "near me" / "cost" run per town code, so 2 x 2 x 3 = 12.
  // (An unknown town shares the project's code, so its "near me" and "cost" rows would merge with Richmond's.)
  res = await b.post('/simple/setup/2', { towns: ['Richmond', 'Lexington'], other: '' });
  assert.equal(res.statusCode, 302);
  res = await b.get('/simple/setup?step=3');
  assert.match(res.body, /Who do you lose to\?/);
  // The owner sees the weekly map-check estimate and an unticked confirmation box.
  assert.match(res.body, /name="confirm" value="1"/);
  assert.match(res.body, /weekly map checks: 10 map grids[^<]*about \$\d[^<]* a week/);
  assert.doesNotMatch(res.body, /name="confirm" value="1"[^>]*checked/);
  res = await b.post('/simple/setup/3', { rivals: ['bluegrassroofing.com', '', ''] });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /^\/seo\?project=\d+$/, 'BUG-041: the redirect keeps ?project=');
  const prof = await one('SELECT * FROM simple_profiles');
  assert.ok(prof);
  const rivals = typeof prof.rivals === 'string' ? JSON.parse(prof.rivals) : prof.rivals;
  assert.deepEqual(rivals, ['bluegrassroofing.com']);
  const n = await one('SELECT COUNT(*) n FROM keywords WHERE tags = "core"');
  assert.equal(Number(n.n), 12);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "rank_check"')).n), 1);
  // No confirmation: no paid schedule and no map job.
  assert.equal(Number((await one('SELECT COUNT(*) n FROM map_rank_schedules')).n), 0, 'owner without confirm gets no schedules');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "map_rank_schedule"')).n), 0);
  // The draft cookie is cleared once the profile is saved.
  assert.ok(!/rh_simple_draft=[^;]/.test(b.cookie()));
  // With a profile, /seo no longer goes to setup.
  res = await b.get('/seo');
  assert.doesNotMatch(String(res.headers.location || ''), /simple\/setup/);
});

test('step 1 with nothing selected re-renders with an error; step 3 names an unknown town', async () => {
  const b = await owner();
  let res = await b.post('/simple/setup/1', { other: '' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Pick at least one/);
  await b.post('/simple/setup/1', { services: ['roof repair'] });
  res = await b.post('/simple/setup/2', { towns: ['Berea'] });
  assert.equal(res.statusCode, 302);
  res = await b.get('/simple/setup?step=3');
  assert.match(res.body, /Berea[^<]*checked as Richmond KY/);
});

test('Advanced mode keeps /seo on the toolkit dashboard; a viewer cannot save a profile', async () => {
  const b = await owner();
  await q('UPDATE users SET ui_mode = "advanced"');
  let res = await b.get('/seo');
  assert.equal(res.statusCode, 302);
  assert.doesNotMatch(res.headers.location, /simple\/setup/);
  await q('UPDATE users SET ui_mode = "simple", role = "viewer"');
  res = await b.post('/simple/setup/1', { services: ['roof repair'] });
  assert.equal(res.statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM simple_profiles')).n), 0);
});

test('suggested rivals come from the latest map grid, never our own domain', async () => {
  const b = await owner();
  const p = await one('SELECT id, workspace_id FROM projects');
  const grid = { n: 1, cells: [{ row: 0, col: 0, position: 2, top: [{ title: 'Acme Roofing', domain: 'acmeroofing.example', rank: 1 }, { title: 'Bluegrass Roofing', domain: 'bluegrassroofing.com', rank: 2 }] }] };
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost) VALUES (?, ?, ?, 0)', [p.id, 'roof repair', JSON.stringify(grid)]);
  await b.post('/simple/setup/1', { services: ['roof repair'] });
  await b.post('/simple/setup/2', { towns: ['Richmond'] });
  const res = await b.get('/simple/setup?step=3');
  assert.match(res.body, /value="bluegrassroofing\.com"/);
  assert.doesNotMatch(res.body, /value="acmeroofing.example"/);
});

async function throughStep2(b) {
  await b.post('/simple/setup/1', { services: ['roof repair', 'gutters'] });
  await b.post('/simple/setup/2', { towns: ['Richmond', 'Lexington'] });
}

test('a member (Crew) sees "Your owner turns on weekly map checks", no money, and even a forged confirm creates no schedule', async () => {
  const b = await owner();
  await q('UPDATE users SET role = "member"');
  await throughStep2(b);
  let res = await b.get('/simple/setup?step=3');
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Your owner turns on weekly map checks\./);
  assert.doesNotMatch(res.body, /name="confirm"/);
  assert.doesNotMatch(res.body, /\$\d/, 'no money text for a member');
  res = await b.post('/simple/setup/3', { rivals: ['', '', ''], confirm: '1' });
  assert.equal(res.statusCode, 302);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM keywords WHERE tags = "core"')).n), 12, 'keywords still saved');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM map_rank_schedules')).n), 0, 'member gets no schedules');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "map_rank_schedule"')).n), 0);
});

test('the owner who confirms gets the weekly schedules, one queued run each, listed on the Map Rank schedules tab', async () => {
  const b = await owner();
  await throughStep2(b);
  let res = await b.post('/simple/setup/3', { rivals: ['', '', ''], confirm: '1' });
  assert.equal(res.statusCode, 302);
  const sched = await q('SELECT * FROM map_rank_schedules ORDER BY id');
  assert.equal(sched.length, 10);
  const u = await one('SELECT id FROM users');
  assert.ok(sched.every((s) => s.active === 1 && s.next_run_at != null && Number(s.est_cost) > 0 && s.created_by === u.id));
  const jobs = await q('SELECT payload, state FROM jobs WHERE type = "map_rank_schedule"');
  assert.equal(jobs.length, sched.length, 'one queued job per schedule');
  assert.ok(jobs.every((j) => j.state === 'queued'));
  const p = await one('SELECT id FROM projects');
  res = await b.get(`/local/map-rank?project=${p.id}&tab=schedule-share`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /roof repair lexington ky/);
  // Re-running step 3 with confirm does not duplicate schedules or jobs.
  await throughStep2(b);
  await b.post('/simple/setup/3', { rivals: ['', '', ''], confirm: '1' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM map_rank_schedules')).n), 10);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "map_rank_schedule"')).n), 10);
});
