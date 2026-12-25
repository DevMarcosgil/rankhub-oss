// test/simple.cards.test.js — "Do this week" and "Did it work" on the SEO Simple home (plan 1 Task 11).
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

async function home() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'c@example.com', password: 'longenough123', name: 'C', workspace: 'Cards Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects');
  await q('INSERT INTO simple_profiles (project_id, services, towns, rivals) VALUES (?, ?, ?, ?)', [p.id, '["roof repair"]', '["Richmond"]', '[]']);
  const k = await q('INSERT INTO keywords (project_id, keyword, location_code, device, tags) VALUES (?, "roof repair richmond ky", 1017874, "mobile", "core")', [p.id]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, top10) VALUES (?, CURDATE(), ?, "roof repair richmond ky", 6, "[]")', [p.id, k.insertId]);
  const c = await q('INSERT INTO crawls (project_id, state, health_score) VALUES (?, "done", 90)', [p.id]);
  await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url) VALUES (?, "slow_ttfb", "warning", "https://acmeroofing.example/a"), (?, "slow_ttfb", "warning", "https://acmeroofing.example/b")', [c.insertId, c.insertId]);
  return { cookie, project: p };
}
const section = (body, id) => (body.match(new RegExp(`<section class="simple-section" id="${id}">[\\s\\S]*?</section>`)) || [''])[0];
const post = (cookie, payload) => browserRequest(app, { method: 'POST', url: '/simple/actions', headers: { cookie }, payload });

test('cards render from live data; take, done and skip change what shows; skipped hides for 30 days', async () => {
  const { cookie, project } = await home();
  let res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  let cards = section(res.body, 'cards');
  assert.match(cards, /Do this week/);
  assert.match(cards, /Write a page for roof repair in Richmond/);
  assert.match(cards, /2 pages are slow to start loading/);
  // The engine key is only inside the (i), never in a card title.
  assert.ok(![...cards.matchAll(/<h3>([^<]*)<\/h3>/g)].some((m) => /slow_ttfb/.test(m[1])));
  assert.match(cards, /<details class="info">[\s\S]*issue:slow_ttfb/);
  res = await post(cookie, { project: String(project.id), key: 'issue:slow_ttfb', title: '2 pages are slow to start loading', details: 'x', choice: 'take' });
  assert.equal(res.statusCode, 302);
  let row = await one('SELECT * FROM customer_actions WHERE source_url = "simple:issue:slow_ttfb"');
  assert.equal(row.status, 'open'); assert.equal(row.priority, 'high');
  res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  assert.match(section(res.body, 'cards'), /slow to start loading[\s\S]*value="done">Done</);
  await post(cookie, { project: String(project.id), key: 'issue:slow_ttfb', choice: 'done' });
  row = await one('SELECT * FROM customer_actions WHERE source_url = "simple:issue:slow_ttfb"');
  assert.equal(row.status, 'done');
  res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  assert.doesNotMatch(section(res.body, 'cards'), /slow to start loading/);
  await post(cookie, { project: String(project.id), key: 'page:roof repair richmond ky', title: 't', choice: 'skip' });
  res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  assert.doesNotMatch(section(res.body, 'cards'), /Write a page for roof repair/);
  // A skipped card is not open work on the Actions page counts or in notifications.
  const notes = await app.inject({ method: 'GET', url: '/x/notifications', headers: { cookie } });
  assert.doesNotMatch(notes.body, /simple:page/);
  await q('UPDATE customer_actions SET observed_at = DATE_SUB(NOW(), INTERVAL 31 DAY) WHERE source_url = "simple:page:roof repair richmond ky"');
  res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  assert.match(section(res.body, 'cards'), /Write a page for roof repair/);
});

test('a bad key or choice is refused and writes nothing', async () => {
  const { cookie, project } = await home();
  assert.equal((await post(cookie, { project: String(project.id), key: 'nonsense', choice: 'take' })).statusCode, 400);
  assert.equal((await post(cookie, { project: String(project.id), key: 'issue:slow_ttfb', choice: 'delete' })).statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM customer_actions')).n), 0);
});

test('Did it work shows 12 weekly points and the Done marks; movers list the keyword that moved', async () => {
  const { cookie, project } = await home();
  const k = await one('SELECT id FROM keywords WHERE project_id = ?', [project.id]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, top10) VALUES (?, DATE_SUB(CURDATE(), INTERVAL 7 DAY), ?, "roof repair richmond ky", 11, "[]")', [project.id, k.id]);
  // Ruling: the done timestamp is observed_at (not updated_at).
  await q('INSERT INTO customer_actions (workspace_id, project_id, title, source_url, status, priority, created_by, observed_at) SELECT workspace_id, id, "Did a thing", "simple:gbp:gbp.posts_30d", "done", "high", 1, DATE_SUB(NOW(), INTERVAL 3 DAY) FROM projects WHERE id = ?', [project.id]);
  const res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  const hist = section(res.body, 'history');
  assert.match(hist, /Did it work/);
  assert.match(hist, /data-weeks="12"/);
  assert.match(hist, /Did a thing/);
  assert.match(hist, /Moved up[\s\S]*roof repair richmond ky[\s\S]*#11 → #6/);
  assert.doesNotMatch(res.body.replace(/<script[\s\S]*?<\/script>/g, ''), /\$\d/, 'the Simple home quotes no price');
});

test('a failing GBP audit check becomes the first card with the dictionary words', async () => {
  const { cookie, project } = await home();
  await q('UPDATE projects SET settings = ? WHERE id = ?', [JSON.stringify({ cid: '1234567890' }), project.id]);
  const result = { score: 40, failing: [{ id: 'P5.1', checkKey: 'gbp.posts_30d', points: 6, earned: 0 }] };
  await q('INSERT INTO gbp_audits (workspace_id, cid, state, result) VALUES (?, "1234567890", "done", ?)', [project.workspace_id, JSON.stringify(result)]);
  const res = await app.inject({ method: 'GET', url: '/seo', headers: { cookie } });
  const cards = section(res.body, 'cards');
  const first = (cards.match(/<h3>([^<]*)<\/h3>/) || [])[1];
  assert.equal(first, 'You have not posted on Google lately');
  assert.match(cards, /href="\/local\/gbp-agent">Do it for me</);
});
