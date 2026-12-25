// Website Builder WB-2 — in-place refresh regression (2026-12-20).
// Defect (signed-in owner verification Dec 20 09:04 ET): a chat edit worked
// server-side (v2 snapshot created, AI reply shown) but the editor page did
// NOT update in place — the header still read "Draft v1" and History still
// showed only v1 until a navigation/reload. Root cause: the header status
// line and the History list were server-rendered only (no element ids), the
// chat route response carried no site/history data, /state returned no
// history, and loadState() ignored the site fields it did get.
// These tests use RAW app.inject in the exact browser shape, with the CSRF
// token harvested from the editor page itself (same pattern as
// webbuilder.fixes.test.js) — never the auto-injecting helper.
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

let app, owner, siteId, sessionCookie;
const browserFor = (uid, wid) => createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 }) });
const raw = (method, url, { cookie, headers = {}, payload } = {}) =>
  app.inject({ method, url, headers: { ...(cookie ? { cookie } : {}), ...headers }, payload });

async function csrfCookieFor(cookie) {
  const r = await raw('GET', '/login', { cookie });
  const line = [].concat(r.headers['set-cookie'] || []).find((c) => c.startsWith('rh_csrf='));
  assert.ok(line, 'security hook issued an rh_csrf cookie');
  return line.split(';')[0];
}

// Load the editor exactly like a browser (session + rh_csrf cookie pair) and
// return { body, chat(message) } where chat POSTs with the page-embedded token.
async function editorSession(base) {
  const csrf = await csrfCookieFor(sessionCookie);
  const pair = `${sessionCookie}; ${csrf}`;
  const e = await raw('GET', `${base}/${siteId}/edit?project=${owner.project}`, { cookie: pair });
  assert.equal(e.statusCode, 200, e.body.slice(0, 200));
  const m = e.body.match(/window\.__wbCsrf="([^"]+)"/);
  assert.ok(m && m[1], 'editor embeds its CSRF token');
  const chat = (message) => raw('POST', `${base}/${siteId}/chat?project=${owner.project}`, {
    cookie: pair,
    headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': decodeURIComponent(m[1]) },
    payload: { message },
  });
  return { body: e.body, chat };
}

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const account = await createWorkspaceWithOwner({ email: 'wbrefresh@example.org', password: 'temporary1!test', workspaceName: 'WBRefresh', plan: 'internal' });
  await setWorkspaceApps(account.workspaceId, APP_KEYS);
  const project = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')", [account.workspaceId, 'WBRefresh']);
  await setView(account.workspaceId, account.userId, 'app');
  owner = { uid: account.userId, wid: account.workspaceId, project: Number(project.insertId) };
  sessionCookie = 'rh_session=' + signSession({ uid: owner.uid, wid: owner.wid, sv: 0, exp: Date.now() + 3600000 });
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.post(`/sites/create?project=${owner.project}`, { template_slug: 'summit-lead', name: 'Refresh Site', business_name: 'Refresh Roofing Co' });
  assert.equal(r.statusCode, 303, r.body.slice(0, 200));
  siteId = Number(r.headers.location.match(/\/sites\/(\d+)\/edit/)[1]);
});

after(async () => { await app?.close(); await closePool(); });

test('editor markup exposes in-place refresh hooks and the script consumes them', async () => {
  for (const base of ['/sites', '/ros/sites']) {
    const { body } = await editorSession(base);
    assert.match(body, /id="siteStatus"/, `${base}: header status line has an id the script can update`);
    assert.match(body, /id="histList"/, `${base}: History list has an id the script can update`);
    assert.match(body, /getElementById\('siteStatus'\)/, `${base}: script looks up the status element`);
    assert.match(body, /getElementById\('histList'\)/, `${base}: script looks up the History element`);
    assert.match(body, /renderStatus\(/, `${base}: script renders status from payload data`);
    assert.match(body, /renderHistory\(/, `${base}: script renders History from payload data`);
  }
});

test('chat response carries the new draft version + history (Classic, browser-shaped)', async () => {
  const { chat } = await editorSession('/sites');
  const beforeRow = await one('SELECT head_seq FROM wb_sites WHERE id=?', [siteId]);
  const r = await chat('make the hero darker');
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const out = JSON.parse(r.body);
  assert.equal(out.changed, true, 'edit landed');
  assert.ok(out.reply && out.reply.length > 10, 'reply is non-empty');
  assert.ok(out.site, 'response carries the site status block');
  assert.equal(out.site.head_seq, beforeRow.head_seq + 1, 'site.head_seq is the NEW draft version, not the stale one');
  assert.equal(out.seq, out.site.head_seq, 'seq agrees with site.head_seq');
  assert.ok(Array.isArray(out.history) && out.history.length >= 2, 'response carries the history list');
  const head = out.history.find((h) => h.is_head);
  assert.ok(head, 'history marks the current draft');
  assert.equal(Number(head.seq), out.site.head_seq, 'history head is the new version');
  assert.match(String(head.summary), /Set primary/, 'new history entry describes the edit');
});

test('/state carries site + history so loadState() can refresh in place (ROS)', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.get(`/ros/sites/${siteId}/state?project=${owner.project}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  const j = JSON.parse(r.body);
  const row = await one('SELECT head_seq, live_seq, status FROM wb_sites WHERE id=?', [siteId]);
  assert.equal(j.site.head_seq, row.head_seq, 'state site.head_seq matches the DB');
  assert.ok(Array.isArray(j.history) && j.history.length >= 2, 'state carries history');
  assert.ok(j.history.some((h) => h.is_head && Number(h.seq) === row.head_seq), 'state history head is current');
});

test('chat-driven undo also returns refreshed site + history (ROS, browser-shaped)', async () => {
  const { chat } = await editorSession('/ros/sites');
  const beforeRow = await one('SELECT head_seq FROM wb_sites WHERE id=?', [siteId]);
  const r = await chat('undo that');
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const out = JSON.parse(r.body);
  assert.equal(out.changed, true, 'undo landed');
  assert.ok(out.site, 'undo response carries the site status block');
  assert.equal(out.site.head_seq, beforeRow.head_seq - 1, 'head moved back by one');
  const head = (out.history || []).find((h) => h.is_head);
  assert.ok(head && Number(head.seq) === out.site.head_seq, 'history head follows the undo');
});
