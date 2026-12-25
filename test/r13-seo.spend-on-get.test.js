// r13-seo acceptance: every page and endpoint this track added or changed makes zero DataForSEO / Anthropic / outside
// calls and writes no spend, usage, cache, job (or other) rows on a GET, whatever the query string carries (run=1,
// confirm=1, action fields). Same probe shape as r12-seo.spend-on-get.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-test-not-real';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, guardFetch } = await import('./r13-seo.fixture.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

async function counts() {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND (table_name LIKE 'spend%' OR table_name IN ('usage_ledger', 'jobs', 'api_cache', 'rank_runs', 'rank_alerts', 'rank_alert_rules', 'keywords', 'content_wp_drafts', 'content_docs', 'competitor_watch', 'reports', 'external_actions'))")).map((r) => r.t || r.TABLE_NAME);
  const out = {};
  for (const t of tables) out[t] = Number((await one(`SELECT COUNT(*) AS n FROM \`${t}\``)).n);
  return out;
}

test('GET never spends, calls out, writes or queues on any page or endpoint this track touched', async () => {
  await resetTables();
  const t = await tenant(app, 'r13spend@example.com', { settings: { service_areas: { cities: ['Berea KY'], zips: ['40475'] } } });
  const p = t.projectId;
  const kw = await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume, loc_name) VALUES (?, "roof repair", 1017874, "desktop", 90, "40475,Kentucky,United States")', [p]);
  const today = new Date().toISOString().slice(0, 10);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, top10, paid_position, serp_features, loc_name) VALUES (?, ?, ?, "roof repair", 1017874, "desktop", 3, ?, 2, ?, "40475,Kentucky,United States")', [p, today, kw.insertId, JSON.stringify([{ rank: 1, domain: 'rival.com' }, { rank: 3, domain: 'acmeroofing.example' }]), JSON.stringify({ paid: true, paid_position: 2, paid_top: [{ rank: 1, domain: 'rival.com' }, { rank: 2, domain: 'acmeroofing.example' }] })]);
  const doc = await q('INSERT INTO content_docs (workspace_id, project_id, kind, title, body) VALUES (?, ?, "draft", "Roof repair", "# Roof repair\\n\\nText.")', [t.workspaceId, p]);
  const rep = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule) VALUES (?, ?, "R", "[]", ?, "none")', [t.workspaceId, p, 'b'.repeat(32)]);
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run', 'write', 'publish'] })).raw;
  const before = await counts();
  const R = `project=${p}&run=1&confirm=1`;
  const pages = [
    `/seo/position-tracking?${R}`,
    `/seo/position-tracking?${R}&action=add-locations&keywords=roof%20repair&zips=40403&loc=Berea,Kentucky,United%20States`,
    `/seo/position-tracking?${R}&action=check`,
    `/seo/position-tracking?${R}&tab=paid`,
    `/seo/position-tracking?${R}&tab=share-of-voice`,
    `/seo/position-tracking?${R}&tab=devices-locations`,
    `/pr/alerts?${R}`,
    `/pr/alerts?${R}&action=rank-rules-save&drop_threshold=1&gain_threshold=1`,
    `/content/my-content?${R}&doc=${doc.insertId}`,
    `/content/my-content?${R}&doc=${doc.insertId}&wp=hello`,
    `/content/docs/${doc.insertId}/export.docx?${R}`,
    `/content/docs/${doc.insertId}/export.html?${R}`,
    `/content/docs/${doc.insertId}/wordpress-draft?${R}`,
    `/seo/organic-rankings?${R}&domain=acmeroofing.example&subfolder=/roof-repair/`,
    `/seo/organic-rankings?${R}&scope=url&url=https://acmeroofing.example/roof-repair/`,
    `/reports/schedules?${R}&action=cadence&report_id=${rep.insertId}&schedule=daily&recipient=x@example.com`,
  ];
  const apiGets = [
    `/api/v1/projects/${p}/competitors`,
    `/api/v1/projects/${p}/rank-alerts`,
    `/api/v1/tools/seo/position-tracking?project=${p}&tab=paid&run=1&confirm=1`,
    `/api/v1/tools/seo/position-tracking?project=${p}&tab=share-of-voice&run=1`,
    `/api/v1/tools/seo/organic-rankings?project=${p}&subfolder=/roof-repair/&run=1&confirm=1`,
  ];
  const g = guardFetch();
  try {
    for (const url of pages) {
      const r = await t.b.get(url);
      assert.ok(r.statusCode < 500, `${url} -> ${r.statusCode} ${String(r.body).slice(0, 200)}`);
    }
    for (const url of apiGets) {
      const r = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } });
      assert.ok(r.statusCode < 500, `${url} -> ${r.statusCode} ${String(r.body).slice(0, 200)}`);
    }
  } finally { g.restore(); }
  assert.deepEqual(g.calls, [], 'no paid or outside call on GET');
  const after = await counts();
  for (const [tb, n] of Object.entries(after)) assert.equal(n, before[tb], `${tb} changed on GET (${before[tb]} -> ${n})`);
  assert.equal((await one('SELECT schedule FROM reports WHERE id = ?', [rep.insertId])).schedule, 'none');
});
