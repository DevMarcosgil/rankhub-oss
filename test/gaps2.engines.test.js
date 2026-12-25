import { browserRequest } from './helpers.js';
// Gap lane 2: Strategy Builder share link + Send to Content (G40), On-Page campaigns (G43/G44),
// Map Rank weekly schedule, tag view and share link (G104). Through the app with inject(); paid calls faked.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const { parsePagePairs, campaignRows } = await import('../src/tools/seo-engines.js');
const { onPageJobDeps } = await import('../src/jobs/onpage_campaign.js');
const { mapRankJobDeps } = await import('../src/jobs/map_rank_schedule.js');
const { tagRollup, gridPrice } = await import('../src/tools/local.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'l2@example.com', password: 'longenough123', name: 'L', workspace: 'L Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '1017874' } });
  await q('DELETE FROM keywords');
  await q('DELETE FROM jobs');
  return { cookie, project: await one('SELECT * FROM projects'), workspace: await one('SELECT * FROM workspaces') };
}
const post = (s, url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie: s.cookie }, payload });
// Migration 253: the share address is shown once, carried in the redirect as new_share.
const newShare = (r) => new URL(r.headers.location, 'http://x').searchParams.get('new_share');
const get = (s, url) => app.inject({ method: 'GET', url, headers: s ? { cookie: s.cookie } : {} });

// ---------- G40 ----------
test('strategy list: Brief links to the brief generator (no run), share link is read-only and revocable', async () => {
  const s = await signup();
  const l = await q('INSERT INTO keyword_lists (workspace_id, project_id, name, seed, location_code, items_count, clusters_count) VALUES (?, ?, "Roof repair", "roof repair", 2840, 2, 1)', [s.workspace.id, s.project.id]);
  await q('INSERT INTO keyword_list_items (list_id, keyword, cluster, role, volume, difficulty, intent) VALUES (?, "roof repair", "repair", "pillar", 9000, 40, "commercial"), (?, "roof repair cost", "repair", "subpage", 900, 20, "informational")', [l.insertId, l.insertId]);
  const vm = (await get(s, `/seo/keyword-strategy?project=${s.project.id}&list=${l.insertId}&format=json`)).json();
  const plan = vm.tables.find((t) => t.title.startsWith('Plan:'));
  assert.ok(plan.columns.some((c) => c.key === 'content'));
  assert.equal(plan.rows[0].contentHref, `/content/brief-generator?keyword=roof%20repair&location=2840&project=${s.project.id}`);
  assert.doesNotMatch(plan.rows[0].contentHref, /run=1/, 'Send to Content never spends on its own');
  assert.equal(vm.extra.share, null);

  const page = await get(s, `/seo/keyword-strategy?project=${s.project.id}&list=${l.insertId}`);
  assert.match(page.body, /Create read-only share link/);
  const r = await post(s, `/x/share/list/${l.insertId}`, { back: `/seo/keyword-strategy?list=${l.insertId}` });
  assert.equal(r.statusCode, 302);
  const link = { token: newShare(r) };
  assert.equal(link.token.length, 48);
  const stored = await one('SELECT token, token_hash FROM engine_share_links WHERE kind = "list"');
  assert.equal(stored.token, null, 'only the hash is stored');
  assert.equal(stored.token_hash.length, 64);
  await post(s, `/x/share/list/${l.insertId}`, {});
  assert.equal((await one('SELECT COUNT(*) AS n FROM engine_share_links')).n, 1, 'sharing twice reuses the live link');

  const pub = await get(null, `/share/list/${link.token}`);
  assert.equal(pub.statusCode, 200);
  assert.match(pub.body, /Keyword plan: Roof repair/);
  assert.match(pub.body, /roof repair cost/);
  assert.match(pub.body, /noindex/);
  assert.doesNotMatch(pub.body, /<form/, 'nothing on the shared page can write');

  await post(s, `/x/share/list/${l.insertId}/revoke`, {});
  assert.equal((await get(null, `/share/list/${link.token}`)).statusCode, 404);
  assert.equal((await get(null, '/share/list/not-a-token')).statusCode, 404);

  // another workspace cannot share this list
  const other = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'x@example.com', password: 'longenough123', name: 'X', workspace: 'X Co' } });
  const r2 = await browserRequest(app, { method: 'POST', url: `/x/share/list/${l.insertId}`, headers: { cookie: cookieFrom(other) }, payload: {} });
  assert.equal(r2.statusCode, 404);
});

// ---------- G43 / G44 ----------
test('parsePagePairs and campaign priority', () => {
  const { pairs, bad } = parsePagePairs('https://a.com/x | Roof Repair\nb.com/y, metal roof\nnot a line\n\n');
  assert.deepEqual(pairs, [{ url: 'https://a.com/x', keyword: 'roof repair' }, { url: 'https://b.com/y', keyword: 'metal roof' }]);
  assert.equal(bad.length, 1);
  const rows = campaignRows([
    { id: 1, url: 'u1', keyword: 'k1', volume: 1000, position: 12, ideas_count: 4, checked_at: new Date() },
    { id: 2, url: 'u2', keyword: 'k2', volume: 100, position: 2, ideas_count: 1, checked_at: new Date() },
    { id: 3, url: 'u3', keyword: 'k3', volume: null, position: 5, ideas_count: 3, checked_at: new Date() },
    { id: 4, url: 'u4', keyword: 'k4', volume: 500, position: null, ideas_count: null, checked_at: null },
  ]);
  assert.equal(rows[0].id, 1);
  assert.equal(rows[0].priority, 100);
  assert.equal(rows[0].band, 'high');
  assert.equal(rows.find((r) => r.id === 2).band, 'low');
  assert.equal(rows.find((r) => r.id === 3).band, 'needs volume');
  assert.equal(rows.find((r) => r.id === 4).band, 'not checked');
});

test('on-page campaign: create with import from Position Tracking, priced run, job checks pages, re-run', async () => {
  const s = await signup();
  const k = await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "roof repair richmond ky", 1017874, "desktop", 500)', [s.project.id]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url, serp_features, top10) VALUES (?, CURDATE(), ?, "roof repair richmond ky", 1017874, "desktop", 14, "https://acmeroofing.example/roof-repair/", "{}", "[]")', [s.project.id, k.insertId]);

  const empty = (await get(s, `/seo/on-page-checker?project=${s.project.id}&tab=campaign&format=json`)).json();
  assert.equal(empty.state, 'empty');
  assert.equal(empty.extra.trackable, 1);
  assert.deepEqual(empty.tabs.map((t) => t.key), ['page', 'campaign']);

  const r = await post(s, '/x/onpage/campaigns', { project: String(s.project.id), name: 'Richmond pages', location_code: '1017874', device: 'desktop', pages: 'https://acmeroofing.example/ | roof repair', import: '1' });
  assert.equal(r.statusCode, 302);
  const c = await one('SELECT * FROM onpage_campaigns');
  const pages = await q('SELECT * FROM onpage_campaign_pages ORDER BY id');
  assert.equal(pages.length, 2);
  assert.equal(pages[1].source, 'tracking');
  assert.equal(pages[1].volume, 500);
  assert.equal(pages[1].position, 14);

  const vm = (await get(s, `/seo/on-page-checker?project=${s.project.id}&tab=campaign&format=json`)).json();
  assert.equal(vm.state, 'collecting');
  assert.equal(vm.extra.price.uncached, 2);
  assert.equal(vm.extra.price.estimate, 0.004);
  assert.equal((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n, 0, 'rendering never spends');
  const html = await get(s, `/seo/on-page-checker?project=${s.project.id}&tab=campaign`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /about \$0\.0040/);

  // run without the confirmation is refused
  await post(s, `/x/onpage/campaigns/${c.id}/run`, {});
  assert.equal((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "onpage_campaign"')).n, 0);
  await post(s, `/x/onpage/campaigns/${c.id}/run`, { confirm: '1' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "onpage_campaign"')).n, 1);

  const seen = [];
  onPageJobDeps.analyze = async ({ url, keyword, location }) => { seen.push({ url, keyword, location }); return { res: { cost: 0.002 }, parsed: { position: url.endsWith('/') && keyword === 'roof repair' ? 7 : null }, ideas: [{ category: 'semantic', text: 'a' }, { category: 'content', text: 'b' }, { category: 'semantic', text: 'c' }], myWords: 900, median: 1700 }; };
  onPageJobDeps.client = () => ({ call: async () => { throw new Error('fake analyze only'); } });
  const t = await tick({ budgetMs: 15000 });
  assert.equal(t.done, 1);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].location, 1017874);
  const after1 = await q('SELECT * FROM onpage_campaign_pages ORDER BY id');
  assert.equal(after1[0].position, 7);
  assert.equal(after1[1].position, 14, 'imported deeper position kept when the top-10 check misses');
  assert.equal(after1[1].ideas_count, 3);
  const vm2 = (await get(s, `/seo/on-page-checker?project=${s.project.id}&tab=campaign&format=json`)).json();
  assert.equal(vm2.state, 'ok');
  const top = vm2.tables[0].rows[0];
  assert.equal(top.keyword, 'roof repair richmond ky');
  assert.equal(top.potTraffic, 140);
  assert.equal(top.priority, 100);
  assert.equal(vm2.tables[0].rows[1].band, 'needs volume');
  assert.equal(vm2.tables[1].rows[0].category, 'semantic');

  // re-run queues a fresh job (the first one is done)
  await post(s, `/x/onpage/campaigns/${c.id}/run`, { confirm: '1' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "onpage_campaign" AND state = "queued"')).n, 1);
});

// ---------- G104 ----------
function mapsDfs() {
  const calls = [];
  return { calls, call: async (endpoint, task) => { calls.push({ endpoint, task }); return { cost: 0.002, cached: false, result: [{ items: [{ type: 'maps_search', rank_group: 1, title: 'Roof Cat', domain: 'roofcat.example' }, { type: 'maps_search', rank_group: 2, title: 'Acme Roofing', domain: 'acmeroofing.example' }] }] }; } };
}

test('map rank schedule: owner opt-in after price confirmation, weekly job stores a run and queues the next', async () => {
  const s = await signup();
  const page = (await get(s, `/local/map-rank?project=${s.project.id}&tab=schedule-share&format=json`)).json();
  assert.equal(page.state, 'ok');
  assert.ok(page.tabs.some((t) => t.key === 'schedule-share'));
  assert.equal(page.extra.prices[0].perRun, gridPrice(3));
  const html = await get(s, `/local/map-rank?project=${s.project.id}&tab=schedule-share`);
  assert.match(html.body, /Create weekly schedule/);

  await post(s, '/x/map-rank/schedules', { project: String(s.project.id), keyword: 'roof repair', grid: '3' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM map_rank_schedules')).n, 0, 'no schedule without the price confirmation');
  await q('UPDATE users SET role = "member"');
  await post(s, '/x/map-rank/schedules', { project: String(s.project.id), keyword: 'roof repair', grid: '3', confirm: '1' });
  assert.equal((await one('SELECT COUNT(*) AS n FROM map_rank_schedules')).n, 0, 'members cannot opt in');
  await q('UPDATE users SET role = "owner"');
  const r = await post(s, '/x/map-rank/schedules', { project: String(s.project.id), keyword: 'roof repair', grid: '3', radius: '2', tags: 'Money, Richmond', confirm: '1', start: 'now' });
  assert.equal(r.statusCode, 302);
  const sched = await one('SELECT * FROM map_rank_schedules');
  assert.equal(sched.tags, 'money, richmond');
  assert.equal(Number(sched.est_cost), gridPrice(3));
  const job = await one('SELECT * FROM jobs WHERE type = "map_rank_schedule"');
  assert.ok(job, 'first run queued');

  const fake = mapsDfs();
  mapRankJobDeps.client = () => fake;
  const t = await tick({ budgetMs: 15000 });
  assert.equal(t.done, 1);
  assert.equal(fake.calls.length, 9, '3x3 grid = 9 Maps calls');
  const run = await one('SELECT * FROM map_rank_runs');
  assert.equal(run.keyword, 'roof repair');
  const g = typeof run.grid === 'string' ? JSON.parse(run.grid) : run.grid;
  assert.equal(g.cells[0].position, 2);
  assert.equal(g.scheduled, sched.id);
  const next = await one('SELECT * FROM jobs WHERE type = "map_rank_schedule" AND state = "queued"');
  assert.ok(next, 'next week queued');
  assert.ok(new Date(next.run_after) > new Date(Date.now() + 6 * 86400000));

  // pause: the queued run ends without spending
  await post(s, `/x/map-rank/schedules/${sched.id}/pause`, { project: String(s.project.id) });
  await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [next.id]);
  await tick({ budgetMs: 15000 });
  assert.equal(fake.calls.length, 9, 'paused schedule does not spend');
  assert.equal((await one('SELECT COUNT(*) AS n FROM map_rank_runs')).n, 1);

  // tag view + spend meter + share
  await q('INSERT INTO keywords (project_id, keyword, location_code, device, tags) VALUES (?, "roof repair", 1017874, "desktop", "service")', [s.project.id]);
  const tv = (await get(s, `/local/map-rank?project=${s.project.id}&tab=by-tag&format=json`)).json();
  assert.equal(tv.state, 'ok');
  const tags = tv.tables[0].rows.map((x) => x.tag).sort();
  assert.deepEqual(tags, ['money', 'richmond', 'service']);
  assert.equal(tv.tables[0].rows[0].avgPosition, 2);
  const tvHtml = await get(s, `/local/map-rank?project=${s.project.id}&tab=by-tag`);
  assert.equal(tvHtml.statusCode, 200);
  assert.match(tvHtml.body, /By tag/);
  const homeHtml = await get(s, `/local/map-rank?project=${s.project.id}`);
  assert.equal(homeHtml.statusCode, 200);
  assert.match(homeHtml.body, /Schedule &amp; share/);
  const sv = (await get(s, `/local/map-rank?project=${s.project.id}&tab=schedule-share&format=json`)).json();
  assert.equal(sv.kpis[0].value, '$0.0180');
  assert.equal(sv.tables[0].rows[0].status, 'paused');

  const made = await post(s, `/x/share/maprank/${s.project.id}`, {});
  const link = { token: newShare(made) };
  assert.equal(link.token.length, 48);
  const pub = await get(null, `/share/map-rank/${link.token}`);
  assert.equal(pub.statusCode, 200);
  assert.match(pub.body, /Map rankings: Acme Roofing/);
  assert.match(pub.body, /map-cell/);
  assert.doesNotMatch(pub.body, /<form/);
  assert.equal(tagRollup([{ tags: [], total: 9, ranked: 0, top3: 0, avg: null, visibility: 0 }])[0].tag, '(untagged)');
});
