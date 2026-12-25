// PR #780 wire-in: POST /seo/position-tracking/keywords/:id/delete (the route the shipped
// views/tools/partials/pt-keyword-actions.ejs form posts to), plus the rendered-form contract:
// the partial carries its own _csrf field, so the page must render exactly ONE _csrf input in
// that form (the app-wide onSend injector must not add a second — a duplicate parses to an
// array and the CSRF check refuses it) and the field must hold the real per-request token.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup(browser, email) {
  const res = await browser.request({ method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'Test User', workspace: 'Test Co' } });
  assert.equal(res.statusCode, 302);
  return cookieFrom(res);
}

async function projectWithKeywords(browser, email, domain, keywords) {
  await signup(browser, email);
  const res = await browser.request({ method: 'POST', url: '/projects/new', payload: { domain, location_code: '1017818' } });
  assert.equal(res.statusCode, 302);
  const project = await one('SELECT * FROM projects WHERE domain = ?', [domain]);
  const add = await browser.request({ method: 'POST', url: `/projects/${project.id}/keywords`, payload: { keywords: keywords.join('\n'), back: '/seo/position-tracking' } });
  assert.equal(add.statusCode, 302);
  const rows = await q('SELECT id, keyword FROM keywords WHERE project_id = ? ORDER BY keyword', [project.id]);
  assert.equal(rows.length, keywords.length);
  return { project, rows };
}

test('delete route removes the keyword inside its own workspace and redirects with removed=1', async () => {
  const browser = createBrowser(app);
  const { project, rows } = await projectWithKeywords(browser, 'pt-a@example.com', 'pta.com', ['alpha roofing', 'beta roofing']);
  const target = rows.find((r) => r.keyword === 'alpha roofing');
  const res = await browser.request({ method: 'POST', url: `/seo/position-tracking/keywords/${target.id}/delete`, payload: { project_id: String(project.id) } });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, `/seo/position-tracking?project=${project.id}&removed=1`);
  const left = await q('SELECT keyword FROM keywords WHERE project_id = ?', [project.id]);
  assert.deepEqual(left.map((r) => r.keyword), ['beta roofing']);
});

test('delete route cannot touch another workspace: foreign project 404s, foreign keyword id is a no-op', async () => {
  const browserA = createBrowser(app);
  const a = await projectWithKeywords(browserA, 'pt-b1@example.com', 'ptb1.com', ['mine one']);
  const browserB = createBrowser(app);
  const b = await projectWithKeywords(browserB, 'pt-b2@example.com', 'ptb2.com', ['theirs one']);

  // A's session, B's project_id: the workspace-scoped project lookup refuses it.
  let res = await browserA.request({ method: 'POST', url: `/seo/position-tracking/keywords/${b.rows[0].id}/delete`, payload: { project_id: String(b.project.id) } });
  assert.equal(res.statusCode, 404);
  assert.equal((await q('SELECT id FROM keywords WHERE project_id = ?', [b.project.id])).length, 1);

  // A's session, A's project_id, B's keyword id: the scoped JOIN deletes nothing.
  res = await browserA.request({ method: 'POST', url: `/seo/position-tracking/keywords/${b.rows[0].id}/delete`, payload: { project_id: String(a.project.id) } });
  assert.equal(res.statusCode, 302);
  assert.equal((await q('SELECT id FROM keywords WHERE project_id = ?', [b.project.id])).length, 1);
  assert.equal((await q('SELECT id FROM keywords WHERE project_id = ?', [a.project.id])).length, 1);
});

test('rendered rankings page: the partial delete form carries exactly one _csrf field with the real token', async () => {
  const browser = createBrowser(app);
  const { project, rows } = await projectWithKeywords(browser, 'pt-c@example.com', 'ptc.com', ['gamma roofing']);
  const res = await browser.request({ method: 'GET', url: `/seo/position-tracking?project=${project.id}` });
  assert.equal(res.statusCode, 200);
  const form = new RegExp(`<form[^>]*action="/seo/position-tracking/keywords/${rows[0].id}/delete"[\\s\\S]*?</form>`).exec(res.body)?.[0];
  assert.ok(form, 'delete form for the keyword is rendered');
  const tokens = [...form.matchAll(/name="_csrf" value="([^"]*)"/g)].map((m) => m[1]);
  assert.equal(tokens.length, 1, `expected exactly one _csrf field in the delete form, got ${tokens.length}`);
  assert.ok(tokens[0].length > 10, 'the _csrf field holds a real token, not an empty placeholder');
  assert.match(form, new RegExp(`name="project_id" value="${project.id}"`));
});
