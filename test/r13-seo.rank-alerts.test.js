// r13-seo item 4 (API backlog #10): position-tracking notifications. Per-project drop / gain thresholds; a finished
// rank check writes in-app rank_alerts rows from stored positions; /pr/alerts lists them under Rankings. Nothing is
// emailed from these rows (sending stays off) and saving thresholds is POST only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, guardFetch, json, SERP_WITH_ADS } = await import('./r13-seo.fixture.js');
const { rankAlertRows } = await import('../src/engines/pt-summary.js');
const { tick, enqueue } = await import('../src/jobs.js');
const { rankCheckDeps } = await import('../src/jobs/rank_check.js');

// Relative dates: the alert and paid-position reads use DATE_SUB(CURDATE(), INTERVAL n DAY) windows, so a fixed run date goes stale (it broke on 2026-11-05).
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('pure: drop / gain past the thresholds, lost and new; below the threshold or first run is no alert', () => {
  const prev = [{ keyword_id: 1, position: 5 }, { keyword_id: 2, position: 20 }, { keyword_id: 3, position: null }, { keyword_id: 4, position: 1 }, { keyword_id: 5, position: 8 }];
  const cur = [{ keyword_id: 1, keyword: 'a', position: 3 }, { keyword_id: 2, keyword: 'b', position: 3 }, { keyword_id: 3, keyword: 'c', position: 3 }, { keyword_id: 4, keyword: 'd', position: 3 }, { keyword_id: 5, keyword: 'e', position: null }, { keyword_id: 6, keyword: 'f', position: 1 }];
  const at3 = rankAlertRows(cur, prev, { enabled: 1, drop_threshold: 3, gain_threshold: 3 });
  assert.deepEqual(at3.map((a) => `${a.keyword}:${a.kind}`), ['e:lost', 'b:gain', 'c:new']);
  const at2 = rankAlertRows(cur, prev, { enabled: 1, drop_threshold: 2, gain_threshold: 2 });
  assert.deepEqual(at2.map((a) => `${a.keyword}:${a.kind}`), ['d:drop', 'e:lost', 'b:gain', 'a:gain', 'c:new']);
  assert.equal(at2.find((a) => a.kind === 'drop').delta, -2, 'delta > 0 means up, so a drop is negative');
  assert.deepEqual(rankAlertRows(cur, prev, { enabled: 0 }), [], 'off means no rows');
});

test('a finished rank check writes alert rows; /pr/alerts lists them under Rankings; thresholds are per project, POST only', async () => {
  const t = await tenant(app, 'alerts@example.com');
  const ids = [];
  for (const kw of ['roof repair richmond ky', 'flat roof repair', 'roof leak repair', 'metal roof repair']) ids.push((await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, ?, 1017874, "desktop")', [t.projectId, kw])).insertId);
  const prevPos = [5, 20, null, 1];
  for (let i = 0; i < ids.length; i++) await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, top10) VALUES (?, ?, ?, "x", 1017874, "desktop", ?, "[]")', [t.projectId, daysAgo(2), ids[i], prevPos[i]]);

  // GET with the form fields changes nothing.
  await t.b.get(`/pr/alerts?project=${t.projectId}&action=rank-rules-save&drop_threshold=2&gain_threshold=2`);
  assert.equal(await one('SELECT * FROM rank_alert_rules'), null, 'GET never saves thresholds');
  const saved = await t.b.post(`/pr/alerts?project=${t.projectId}`, { action: 'rank-rules-save', enabled: ['0', '1'], drop_threshold: '2', gain_threshold: '2' });
  assert.ok(saved.statusCode < 400, saved.body);
  const rule = await one('SELECT enabled, drop_threshold, gain_threshold FROM rank_alert_rules WHERE project_id = ?', [t.projectId]);
  assert.deepEqual({ ...rule }, { enabled: 1, drop_threshold: 2, gain_threshold: 2 });

  const mailed = [];
  rankCheckDeps.mail = { sendMail: async (m) => { mailed.push(m); return { sent: true }; }, isConfigured: () => true };
  const g = guardFetch((url) => (/dataforseo\.com/.test(url) ? json(SERP_WITH_ADS) : null));
  try {
    await enqueue('rank_check', { key: `rank:${t.projectId}:a`, projectId: t.projectId, runDate: daysAgo(1) }, { workspaceId: t.workspaceId });
    await tick();
  } finally { g.restore(); rankCheckDeps.mail = undefined; }
  assert.ok(g.calls.every((c) => /dataforseo\.com/.test(c.url)), 'only the SERP calls the check buys');
  assert.deepEqual(mailed, [], 'alert rows are in-app only: nothing is emailed');
  const job = await one('SELECT result FROM jobs WHERE type = "rank_check"');
  assert.match(JSON.stringify(job.result), /4 alert row/);
  const rows = await q('SELECT keyword, kind, from_pos, to_pos, delta, location, base_date FROM rank_alerts ORDER BY keyword');
  // fixture: we rank organic #3 everywhere -> 5->3 gain 2, 20->3 gain 17, null->3 new, 1->3 drop 2.
  assert.deepEqual(rows.map((r) => `${r.keyword}:${r.kind}`), ['flat roof repair:gain', 'metal roof repair:drop', 'roof leak repair:new', 'roof repair richmond ky:gain']);
  assert.equal(rows.find((r) => r.kind === 'drop').location, 'Richmond KY');

  const vm = JSON.parse((await t.b.get(`/pr/alerts?project=${t.projectId}&format=json`)).body);
  const ranking = vm.tables.find((x) => /^Rankings \(/.test(x.title));
  assert.ok(ranking, 'Rankings table on /pr/alerts');
  assert.equal(ranking.rows.length, 4);
  assert.ok(ranking.rows.some((r) => r.kind === 'drop' && /#1 to #3 \(-2\)/.test(r.move)));
  const html = (await t.b.get(`/pr/alerts?project=${t.projectId}`)).body;
  assert.match(html, /Rank alert thresholds/);
  assert.match(html, /Rankings \(4\)/);

  // Raising the thresholds and re-running the same day drops the stale rows (idempotent per keyword and day).
  await t.b.post(`/pr/alerts?project=${t.projectId}`, { action: 'rank-rules-save', enabled: ['0', '1'], drop_threshold: '5', gain_threshold: '5' });
  const { writeRankAlerts } = await import('../src/engines/rank-alerts.js');
  const again = await writeRankAlerts(await one('SELECT * FROM projects WHERE id = ?', [t.projectId]), daysAgo(1));
  assert.equal(again.written, 2);
  assert.deepEqual((await q('SELECT kind FROM rank_alerts ORDER BY kind')).map((r) => r.kind), ['gain', 'new']);

  // Another workspace never sees these rows.
  const other = await tenant(app, 'alerts-other@example.com');
  const theirs = JSON.parse((await other.b.get(`/pr/alerts?project=${other.projectId}&format=json`)).body);
  assert.equal(theirs.tables.find((x) => /^Rankings/.test(x.title)).rows.length, 0);
});
