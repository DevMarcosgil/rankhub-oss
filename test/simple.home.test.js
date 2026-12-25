// test/simple.home.test.js — the SEO Simple home, sections 1 and 2 (plan 1 Task 9).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function ownerWithProfile() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'h@example.com', password: 'longenough123', name: 'H', workspace: 'Home Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects');
  await q('INSERT INTO simple_profiles (project_id, services, towns, rivals) VALUES (?, ?, ?, ?)', [p.id, '["roof repair"]', '["Richmond"]', '["rival.com", "acmeroofing.example"]']);
  await q('INSERT INTO keywords (project_id, keyword, location_code, device, tags) VALUES (?, "roof repair richmond ky", 1017874, "mobile", "core"), (?, "roof repair near me", 1017874, "mobile", "core")', [p.id, p.id]);
  return { cookie, project: p };
}
const scoreBlock = (body) => (body.match(/<section class="score-card-big"[\s\S]*?<\/section>/) || [''])[0];
const ymd = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 10);

test('home with a profile and no runs shows the pending block and polls', async () => {
  const { cookie } = await ownerWithProfile();
  const res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const block = scoreBlock(res.body);
  assert.match(block, /First check is running/);
  assert.match(block, /hx-get="\/simple\/home\/score\?project=\d+"/);
  assert.match(block, /hx-trigger="every 60s"/);
  assert.doesNotMatch(block, /\d+%|score-big/, 'never a zero score from an empty run');
  // Simple frame (the rail is hidden by the data-mode CSS from Task 2).
  assert.match(res.body, /<body[^>]*data-mode="simple"/);
  assert.match(res.body, /Where you rank/);
  assert.match(res.body, /not checked yet/);
});

test('home with runs shows the score, the rank table sorted closest-to-win, who is #1, and the rival score', async () => {
  const { cookie, project } = await ownerWithProfile();
  const kws = await q('SELECT id, keyword FROM keywords WHERE project_id = ? ORDER BY id', [project.id]);
  const top = JSON.stringify([{ rank: 1, domain: 'rival.com', url: 'https://rival.com/' }, { rank: 2, domain: 'acmeroofing.example' }]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, top10) VALUES (?, ?, ?, ?, 2, ?), (?, ?, ?, ?, 7, ?), (?, ?, ?, ?, 12, "[]")',
    [project.id, ymd(1), kws[0].id, kws[0].keyword, top, project.id, ymd(1), kws[1].id, kws[1].keyword, top, project.id, ymd(30), kws[1].id, kws[1].keyword]);
  const res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Local Rank Score/);
  assert.match(res.body, /class="score-big">50</);
  assert.match(res.body, /1 of 2 searches have you in the top 3/);
  // closest to win first: the #7 row comes before the #2 row
  const table = (res.body.match(/<table class="simple-table">[\s\S]*?<\/table>/) || [''])[0];
  assert.ok(table.indexOf('roof repair near me') > -1 && table.indexOf('roof repair near me') < table.indexOf('roof repair richmond ky'));
  assert.match(table, /rival\.com/);
  assert.match(table, /class="trend up"/, '#12 four weeks ago, #7 now');
  assert.match(res.body, /Best rival: <strong>rival\.com<\/strong> at <span class="rival-score">100/);
  assert.doesNotMatch(res.body, /Best rival: <strong>acmeroofing.example/, 'our own domain is never a rival');
  assert.match(res.body, /Advanced view/); // link to position tracking
  assert.doesNotMatch(res.body.replace(/<script[\s\S]*?<\/script>/g, ''), /\$\d/, 'the Simple home quotes no price');
});

test('/simple/home/score returns just the fragment; no profile is a 404', async () => {
  const { cookie, project } = await ownerWithProfile();
  let res = await app.inject({ method: 'GET', url: '/simple/home/score', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  assert.doesNotMatch(res.body, /<html/);
  assert.match(res.body, /First check is running/);
  await q('DELETE FROM simple_profiles WHERE project_id = ?', [project.id]);
  res = await app.inject({ method: 'GET', url: '/simple/home/score', headers: { cookie } });
  assert.equal(res.statusCode, 404);
});

test('a plan whose month is used up says checks resume instead of running', async () => {
  const { cookie } = await ownerWithProfile();
  const w = await one('SELECT id FROM workspaces');
  await q('UPDATE workspaces SET plan = "free"');
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached) VALUES (?, "serp/google/organic/live/regular", 5, 0)', [w.id]);
  const res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  const block = scoreBlock(res.body);
  assert.match(block, /resume on the 1st/);
  assert.doesNotMatch(block, /hx-get/);
  assert.doesNotMatch(block, /\$\d/);
});

test('checks that found no top-20 position say so (score stays empty, no poll); a checked but unranked search is not "not checked"', async () => {
  const { cookie, project } = await ownerWithProfile();
  const kws = await q('SELECT id, keyword FROM keywords WHERE project_id = ? ORDER BY id', [project.id]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, top10) VALUES (?, ?, ?, ?, NULL, "[]")', [project.id, ymd(1), kws[0].id, kws[0].keyword]);
  let res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  let block = scoreBlock(res.body);
  assert.match(block, /No top-20 position yet for your 1 checked search\./);
  assert.doesNotMatch(block, /hx-get|score-big/);
  const table = (res.body.match(/<table class="simple-table">[\s\S]*?<\/table>/) || [''])[0];
  assert.match(table, /roof repair richmond ky[\s\S]*?not checked yet<\/td>\s*<td class="num">not in top 20</, 'no map grid = not checked; organic run without a position = not in top 20');
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, top10) VALUES (?, ?, ?, ?, 3, "[]")', [project.id, ymd(1), kws[1].id, kws[1].keyword]);
  res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  block = scoreBlock(res.body);
  // Spec §3.1: the checked-but-unranked search stays in the denominator (1 of 2 = 50), not dropped (was 1 of 1 = 100).
  assert.match(block, /class="score-big">50</);
  assert.match(block, /1 of 2 searches have you in the top 3 \(1 not in the top 20 yet\)/);
});
