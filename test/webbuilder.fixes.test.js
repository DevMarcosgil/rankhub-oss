// Website Builder WB-2 fixes (2026-12-20) — regression tests for the defects
// found in the signed-in owner verification of Dec 20 08:38 ET:
//  1. Editor chat silent failure. ROOT CAUSE: the editor's inline JS fetch
//     sent no CSRF token, so the security hook answered 403 csrf_invalid and
//     the UI rendered (j.reply||'') — a blank "AI:" line. The old route tests
//     passed because test/helpers createBrowser auto-injects x-csrf-token on
//     every POST. These tests therefore use RAW app.inject in the exact shape
//     the real browser sends, with the token taken from the editor page
//     itself — never from the helper.
//  2. ROS "Home" back link pointed at /ros/home (Page Not Found) — ROS home
//     is /ros/today.
//  3. Lead-form honeypot must use the house hidden pattern (div.hp +
//     aria-hidden), not a bare visible-looking label.
//  4. Chat messages persist server-side (migration 904) and render on load.
//  5. Catalog pluralization: "1 page", not "1 pages".
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
process.env.WEBSITE_BUILDER = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');

let app, owner, siteId, siteSlug, sessionCookie;
const browserFor = (uid, wid) => createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 }) });

// Raw inject with an explicit cookie string — no helper CSRF magic.
const raw = (method, url, { cookie, headers = {}, payload } = {}) =>
  app.inject({ method, url, headers: { ...(cookie ? { cookie } : {}), ...headers }, payload });

async function csrfCookieFor(cookie) {
  const r = await raw('GET', '/login', { cookie });
  const line = [].concat(r.headers['set-cookie'] || []).find((c) => c.startsWith('rh_csrf='));
  assert.ok(line, 'security hook issued an rh_csrf cookie');
  return line.split(';')[0];
}

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const account = await createWorkspaceWithOwner({ email: 'wbfix@example.org', password: 'temporary1!test', workspaceName: 'WBFix', plan: 'internal' });
  await setWorkspaceApps(account.workspaceId, APP_KEYS);
  const project = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')", [account.workspaceId, 'WBFix']);
  await setView(account.workspaceId, account.userId, 'app');
  owner = { uid: account.userId, wid: account.workspaceId, project: Number(project.insertId) };
  sessionCookie = 'rh_session=' + signSession({ uid: owner.uid, wid: owner.wid, sv: 0, exp: Date.now() + 3600000 });
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.post(`/sites/create?project=${owner.project}`, { template_slug: 'summit-lead', name: 'Fix Site', business_name: 'Fix Roofing Co' });
  assert.equal(r.statusCode, 303, r.body.slice(0, 200));
  siteId = Number(r.headers.location.match(/\/sites\/(\d+)\/edit/)[1]);
  siteSlug = (await one('SELECT slug FROM wb_sites WHERE id=?', [siteId])).slug;
});

after(async () => { await app?.close(); await closePool(); });

test('defect 5+2: catalog pluralizes page counts; ROS shell links Home to /ros/today', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const c = await b.get(`/sites?project=${owner.project}`);
  assert.equal(c.statusCode, 200);
  assert.match(c.body, /1 page · token-driven design/, 'One-Page Link card says 1 page');
  assert.doesNotMatch(c.body, /1 pages ·/, 'no 1 pages anywhere');
  assert.match(c.body, /4 pages · token-driven design/, 'Summit Lead still pluralizes 4 pages');
  const ros = await b.get(`/ros/sites?project=${owner.project}`);
  assert.equal(ros.statusCode, 200, ros.body.slice(0, 200));
  assert.doesNotMatch(ros.body, /\/ros\/home\?/, 'no /ros/home back link');
  assert.match(ros.body, /\/ros\/today\?project=/, 'back link points at the real ROS home');
});

test('defect 1: the real UI shape — no CSRF token is a 403 (the original silent failure)', async () => {
  const csrf = await csrfCookieFor(sessionCookie);
  const r = await raw('POST', `/sites/${siteId}/chat?project=${owner.project}`, {
    cookie: `${sessionCookie}; ${csrf}`,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    payload: { message: 'make the hero darker' },
  });
  assert.equal(r.statusCode, 403, r.body.slice(0, 200));
  assert.match(r.body, /csrf_invalid/);
});

test('defect 1: editor page embeds a working CSRF token and an error-surfacing chat handler', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const e = await b.get(`/sites/${siteId}/edit?project=${owner.project}`);
  assert.equal(e.statusCode, 200);
  assert.match(e.body, /x-csrf-token/, 'chat fetch sends the CSRF header');
  assert.match(e.body, /did not go through/, 'chat failures surface a visible message, never a blank AI line');
  const m = e.body.match(/window\.__wbCsrf="([^"]+)"/);
  assert.ok(m && m[1], 'editor embeds its CSRF token');
  // Same-load pairing, exactly like a browser: harvest the rh_csrf cookie,
  // load the editor with THAT cookie, and use the token embedded in THAT
  // response. (Harvesting the cookie from a separate /login fetch rotates
  // the token and pairs the POST with the wrong cookie.)
  const csrf = await csrfCookieFor(sessionCookie);
  const pair = `${sessionCookie}; ${csrf}`;
  const e2 = await raw('GET', `/sites/${siteId}/edit?project=${owner.project}`, { cookie: pair });
  assert.equal(e2.statusCode, 200, e2.body.slice(0, 200));
  const m2 = e2.body.match(/window\.__wbCsrf="([^"]+)"/);
  assert.ok(m2 && m2[1], 'raw editor load embeds its CSRF token');
  assert.equal(decodeURIComponent(m2[1]), decodeURIComponent(csrf.split('=')[1]), 'embedded token matches the cookie the browser holds');
  const beforeRow = await one('SELECT head_seq FROM wb_sites WHERE id=?', [siteId]);
  const r = await raw('POST', `/sites/${siteId}/chat?project=${owner.project}`, {
    cookie: pair,
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': decodeURIComponent(m2[1]) },
    payload: { message: 'make the hero darker' },
  });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const out = JSON.parse(r.body);
  assert.equal(out.changed, true, 'hero-darker produces a real edit');
  assert.match(out.reply, /darkened the main color/);
  const afterRow = await one('SELECT head_seq FROM wb_sites WHERE id=?', [siteId]);
  assert.equal(afterRow.head_seq, beforeRow.head_seq + 1, 'a new draft version was snapshotted');
});

test('defect 1: an honest no-op still replies in words (add my reviews, none on file)', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.post(`/sites/${siteId}/chat?project=${owner.project}`, { message: 'add my reviews' }, { accept: 'application/json' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  const out = JSON.parse(r.body);
  assert.equal(out.changed, false);
  assert.ok(out.reply && out.reply.length > 20, 'reply is never blank');
  assert.match(out.reply, /won't make any up/);
});

test('defect 4: chat log persists server-side and renders on editor reload (both shells)', async () => {
  const rows = await q('SELECT role, body FROM wb_site_chat_messages WHERE site_id=? ORDER BY id ASC', [siteId]);
  assert.ok(rows.length >= 4, `user+AI lines logged, got ${rows.length}`);
  assert.ok(rows.some((r) => r.role === 'user' && /make the hero darker/.test(r.body)), 'user line persisted');
  assert.ok(rows.some((r) => r.role === 'ai' && /darkened the main color/.test(r.body)), 'AI reply persisted');
  const b = browserFor(owner.uid, owner.wid);
  for (const base of ['/sites', '/ros/sites']) {
    const e = await b.get(`${base}/${siteId}/edit?project=${owner.project}`);
    assert.equal(e.statusCode, 200, base);
    assert.match(e.body, /make the hero darker/, `${base} editor re-renders the persisted user line`);
    assert.match(e.body, /darkened the main color/, `${base} editor re-renders the persisted AI reply`);
  }
});

test('defect 3: published page honeypot uses the hidden house pattern', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const pub = await b.post(`/sites/${siteId}/publish?project=${owner.project}`, {});
  assert.equal(pub.statusCode, 303);
  const anon = createBrowser(app, {});
  const page = await anon.get(`/wb/${siteSlug}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /<div class="hp" aria-hidden="true"><label>Leave empty<input type="text" name="company_website"/, 'honeypot is the aria-hidden house pattern');
  assert.doesNotMatch(page.body, /<label class="hp">Company website/, 'no visible Company website label');
  const spam = await anon.post(`/wb/${siteSlug}/lead`, { name: 'Bot', phone: '1', company_website: 'http://spam.example' });
  assert.equal(spam.statusCode, 200);
  const leads = await q('SELECT id FROM wb_site_leads WHERE site_id=?', [siteId]);
  assert.equal(leads.length, 0, 'honeypot submission stored nothing');
});
