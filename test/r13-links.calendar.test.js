// r13 track 2, item 6 (Ahrefs #4): calendar heat map, a day grid over stored rank-check and backlink-snapshot history, $0.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');

const realFetch = globalThis.fetch;
const outside = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { outside.push(url); throw new Error(`network call: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { outside.length = 0; await resetTables(); });

async function tenant(email = 'audit@example.com', domain = 'crawl.example') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'T', workspace: `${email} Co` } });
  const cookie = cookieFrom(res);
  const ws = await one('SELECT w.id FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [email]);
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [ws.id]);
  await q('UPDATE users SET ui_mode = "advanced" WHERE workspace_id = ?', [ws.id]);
  const pid = (await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Crawl", ?, 1017874)', [ws.id, domain])).insertId;
  return { b: createBrowser(app, { cookie }), p: { id: pid, workspace_id: ws.id } };
}

const monitor = await import('../src/backlinks/monitor.js');

test('calendar heat map: one cell per day from stored rank checks, backlink snapshots, lost alerts and imports ($0)', async () => {
  const { b, p } = await tenant('cal@example.com', 'acmeroofing.example');
  const kw = (await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair", 1017874, "desktop")', [p.id])).insertId;
  const kw2 = (await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roofer", 1017874, "desktop")', [p.id])).insertId;
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position) VALUES (?, DATE_SUB(UTC_DATE(), INTERVAL 2 DAY), ?, "roof repair", 1017874, "desktop", 4), (?, DATE_SUB(UTC_DATE(), INTERVAL 2 DAY), ?, "roofer", 1017874, "desktop", 9), (?, DATE_SUB(UTC_DATE(), INTERVAL 9 DAY), ?, "roof repair", 1017874, "desktop", 6)', [p.id, kw, p.id, kw2, p.id, kw]);
  await q('INSERT INTO backlink_snapshots (workspace_id, project_id, domain, domains_count, domains, taken_at) VALUES (?, ?, "acmeroofing.example", 12, "[]", UTC_TIMESTAMP() - INTERVAL 2 DAY)', [p.workspace_id, p.id]);
  await q('INSERT INTO link_alerts (workspace_id, project_id, kind, linking_domain, detected_at) VALUES (?, ?, "lost", "gone.example", UTC_TIMESTAMP() - INTERVAL 1 DAY)', [p.workspace_id, p.id]);
  // rows of another project or workspace never show
  await q('INSERT INTO backlink_snapshots (workspace_id, project_id, domain, domains_count, taken_at) VALUES (?, ?, "x.com", 99, UTC_TIMESTAMP())', [p.workspace_id + 1000, p.id + 1000]);
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (REPEAT("c", 64), "x", "{}", "{}", 0, NOW(), 7)');
  const vm = (await b.get(`/seo/backlinks?project=${p.id}&tab=calendar&format=json`)).json();
  assert.equal(vm.state, 'ok', JSON.stringify(vm).slice(0, 300));
  const cal = vm.extra.calendar;
  assert.equal(cal.days.length, 182);
  assert.ok(cal.weeks.every((w) => w.length === 7));
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const d2 = cal.days.find((d) => d.date === day(2));
  assert.equal(d2.rankChecks, 2);
  assert.equal(d2.avgPos, 6.5);
  assert.equal(d2.snapshots, 1);
  assert.equal(d2.domains, 12);
  assert.equal(d2.level, 4, 'the busiest day is level 4');
  assert.equal(cal.days.find((d) => d.date === day(1)).lost, 1);
  assert.equal(cal.days.find((d) => d.date === day(9)).rankChecks, 1);
  assert.equal(cal.totals.snapshots, 1, "another workspace's snapshot is not counted");
  assert.equal(vm.kpis[0].value, 3, 'three active days');
  assert.deepEqual(vm.tables[0].rows.map((r) => r.date), [day(1), day(2), day(9)]);
  const html = (await b.get(`/seo/backlinks?project=${p.id}&tab=calendar`)).body;
  assert.match(html, /class="r13-cal-grid"/);
  assert.match(html, /r13-cell l4/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n), 0);
  assert.deepEqual(outside, []);
});

test('buildCalendar: Monday-first weeks, levels by quartile of the busiest day', () => {
  const ev = new Map([['2026-10-05', { rankChecks: 8 }], ['2026-10-04', { snapshots: 1 }], ['2026-10-03', { rankChecks: 3, lost: 1 }]]);
  const c = monitor.buildCalendar(ev, { days: 7, today: new Date('2026-10-05T12:00:00Z') });
  assert.equal(c.days[0].date, '2026-09-29');
  assert.equal(c.weeks[0][0], null, '2026-09-29 is a Tuesday, so Monday is padding');
  assert.equal(c.weeks[0][1].date, '2026-09-29');
  assert.equal(c.weeks[1][0].date, '2026-10-05', 'the Monday starts a new column');
  assert.deepEqual(c.days.slice(-3).map((d) => d.level), [2, 1, 4]);
  assert.equal(monitor.levelOf(0, 10), 0);
});
