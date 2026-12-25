// SEO Fix-it at the route level (SEO_FIXIT=1 set before any app import, so config picks it up):
// the Optimizer page gains the Fix-it panel, queue actions are registered in seo_fix_actions, and
// a one-tap POST on a draft-only item answers honestly instead of pretending to apply it. The
// WordPress apply mechanics themselves are pinned in test/seo.fixit.db.test.js with a fake WP.
process.env.SEO_FIXIT = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant } = await import('./r13-seo.fixture.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); assert.equal(config.seo.fixit, true, 'the flag is on for this file'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('flag on: panel renders, the audit item is registered draft-only, and its apply POST answers with the reason', async () => {
  const t = await tenant(app, 'fixit-route@example.com');
  await saveProjectConnection(t.workspaceId, t.projectId, 'wordpress', { url: 'https://wp.example.com', username: 'editor', password: 'application-password' });
  const crawl = await q('INSERT INTO crawls (project_id, workspace_id, state) VALUES (?, ?, "done")', [t.projectId, t.workspaceId]);
  await q('INSERT INTO crawl_pages (crawl_id, url, url_hash, status, title) VALUES (?, ?, ?, 200, ?)', [crawl.insertId, 'https://acmeroofing.example/a', 'b'.repeat(64), 'A page']);
  await q('INSERT INTO crawl_issues (crawl_id, rule_id, severity, url, detail) VALUES (?, "title-missing", "error", "https://acmeroofing.example/a", "no title")', [crawl.insertId]);

  const page = await t.b.get('/seo/optimizer');
  assert.equal(page.statusCode, 200, page.body.slice(0, 400));
  assert.match(page.body, /Fix-it — apply fixes in WordPress, verified by read-back/);
  assert.match(page.body, /Draft only — Audit fixes are page-specific edits/);
  const row = await one('SELECT * FROM seo_fix_actions WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  assert.ok(row, 'the queue action was registered');
  assert.equal(row.state, 'draft_only');
  assert.equal(row.channel, 'draft-only');

  const res = await t.b.post('/seo/optimizer', { run: '1', fixit: 'apply', fp: row.fingerprint, project: String(t.projectId) });
  assert.equal(res.statusCode, 200, res.body.slice(0, 400));
  assert.match(res.body, /Draft only — Audit fixes are page-specific edits/);
  assert.equal((await one('SELECT state FROM seo_fix_actions WHERE id=?', [row.id])).state, 'draft_only', 'nothing was applied');
});
