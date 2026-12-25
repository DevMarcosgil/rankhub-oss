// test/simple.compare.test.js — "Why they beat you" (plan 1 Task 10): the pure rows, the loader, the home section, Measure.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } from './helpers.js';
import { compareRows } from '../src/simple/compare.js';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { loadCompare } = await import('../src/simple/compare.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

test('compareRows marks behind / ahead / even / unknown and writes a todo only when behind', () => {
  const rows = compareRows({ ours: { reviews: 10, rating: 4.9, newest_review_days: 40, profile_score: 39.6, service_pages: 1, speed_ms: 1800, local_links: 0 },
    theirs: { reviews: 40, rating: 4.7, newest_review_days: 3, profile_score: null, service_pages: 6, speed_ms: 600, local_links: 3 } });
  const by = Object.fromEntries(rows.map((r) => [r.key, r]));
  assert.equal(by.reviews.gap, 'behind'); assert.match(by.reviews.todo, /review/i);
  assert.equal(by.rating.gap, 'ahead'); assert.equal(by.rating.todo, null);
  assert.equal(by.newest_review.gap, 'behind');
  assert.equal(by.profile_score.gap, 'unknown'); assert.equal(by.profile_score.theirs, null);
  assert.equal(by.service_pages.gap, 'behind'); assert.match(by.service_pages.todo, /page/i);
  assert.equal(by.speed.gap, 'behind');
  assert.equal(by.local_links.gap, 'behind');
  assert.equal(rows.length, 7);
});

test('equal values are even; nulls on our side are unknown', () => {
  const rows = compareRows({ ours: { reviews: 5 }, theirs: { reviews: 5 } });
  assert.equal(rows.find((r) => r.key === 'reviews').gap, 'even');
  assert.equal(rows.find((r) => r.key === 'speed').gap, 'unknown');
});

async function owner() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'c@example.com', password: 'longenough123', name: 'C', workspace: 'Compare Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const project = await one('SELECT * FROM projects');
  await q('INSERT INTO simple_profiles (project_id, services, towns, rivals) VALUES (?, ?, ?, ?)', [project.id, '["roof repair"]', '["Richmond"]', '["rival.com", "other.com"]']);
  return { cookie, project };
}
async function seedMeasured(project) {
  await q('INSERT INTO local_rival_reviews (project_id, rival_key, name, status, reviews_count, rating, newest) VALUES (?, "d:rival.com", "Rival Roofing", "done", 40, 4.7, NOW())', [project.id]);
  const c = await q('INSERT INTO crawls (project_id, workspace_id, state) VALUES (?, ?, "done")', [project.id, project.workspace_id]);
  await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status, title, h1, ttfb_ms) VALUES (?, "https://acmeroofing.example/roof-repair", ?, 200, "Roof Repair Richmond KY", "", 1800), (?, "https://acmeroofing.example/", ?, 200, "Home", "Welcome", 600)',
    [c.insertId, 'a'.repeat(64), c.insertId, 'b'.repeat(64)]);
}

test('loadCompare reads stored rows for a measured rival; an unmeasured rival has every "theirs" empty', async () => {
  const { project } = await owner();
  await seedMeasured(project);
  const profile = { services: ['roof repair'], towns: ['Richmond'], rivals: ['rival.com', 'other.com'] };
  const r = await loadCompare(project, profile, 'rival.com');
  const by = Object.fromEntries(r.rows.map((x) => [x.key, x]));
  assert.equal(r.measured, true);
  assert.equal(by.reviews.theirs, 40);
  assert.equal(by.rating.theirs, 4.7);
  assert.equal(by.service_pages.ours, 1);
  assert.equal(by.speed.ours, 600, 'median of two is the lower middle');
  assert.equal(by.speed.theirs, null);
  assert.deepEqual(r.rivalReviews, [{ name: 'Rival Roofing', reviews_count: 40 }]);
  const u = await loadCompare(project, profile, 'other.com');
  assert.equal(u.rival, 'other.com');
  assert.equal(u.measured, false);
  assert.ok(u.rows.every((x) => x.theirs === null));
  // A rival not on the profile, or our own domain, falls back to the first rival.
  assert.equal((await loadCompare(project, profile, 'stranger.com')).rival, 'rival.com');
  assert.equal((await loadCompare(project, { ...profile, rivals: ['acmeroofing.example'] }, 'acmeroofing.example')).rival, null);
});

test('the home shows the compare section with the rival picker; Measure watches the rival for free and comes back', async () => {
  const { cookie, project } = await owner();
  await seedMeasured(project);
  const b = createBrowser(app, { cookie });
  let res = await b.get(`/seo?project=${project.id}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Why they beat you/);
  assert.match(res.body, /<option value="rival\.com" selected>/);
  assert.match(res.body, /Google reviews<\/td><td class="num">not measured yet<\/td><td class="num">40</);
  res = await b.get(`/seo?project=${project.id}&rival=other.com`);
  assert.match(res.body, /We have not measured other\.com yet/);
  assert.match(res.body, /action="\/simple\/measure"/);
  res = await b.post('/simple/measure', { project: String(project.id), rival: 'other.com' });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /rival=other\.com.*#compare$/);
  assert.equal((await one('SELECT domain FROM competitor_watch WHERE project_id = ?', [project.id])).domain, 'other.com');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type = "competitor_sitemaps"')).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM local_rival_reviews WHERE status = "queued"')).n), 0, 'no fake queued review row');
  // A rival that is not on the profile is ignored.
  await b.post('/simple/measure', { project: String(project.id), rival: 'stranger.com' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM competitor_watch')).n), 1);
});
