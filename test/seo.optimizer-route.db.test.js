// SEO Optimizer route render (the Workstream-1 regression at the route level): GET /seo/optimizer
// must answer 200 HTML. Before the Fix-it lane it answered 500 "Failed to lookup view 'optimizer'"
// because views/tools/optimizer.ejs never existed; the JSON format masked it (app.js returns the
// view model before view resolution). With SEO_FIXIT unset (default) there is no Fix-it panel.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { tenant } = await import('./r13-seo.fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('GET /seo/optimizer renders 200 with the queue (no missing-view 500), flag off shows no Fix-it panel', async () => {
  const t = await tenant(app, 'opt-route@example.com');
  const crawl = await q('INSERT INTO crawls (project_id, workspace_id, state) VALUES (?, ?, "done")', [t.projectId, t.workspaceId]);
  await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status, title) VALUES (?, ?, ?, 200, ?)', [crawl.insertId, 'https://acmeroofing.example/a', 'a'.repeat(64), 'A page']);
  await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url, detail) VALUES (?, "title-missing", "error", "https://acmeroofing.example/a", "no title")', [crawl.insertId]);
  const page = await t.b.get('/seo/optimizer');
  assert.equal(page.statusCode, 200, page.body.slice(0, 400));
  assert.doesNotMatch(page.body, /Failed to lookup view/);
  assert.match(page.body, /Fix audit rule title-missing on 1 page/);
  assert.doesNotMatch(page.body, /Fix-it — apply fixes in WordPress/);
});
