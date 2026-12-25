// test/r13-crm.click.test.js — r13 CRM track (2026-10-06), BQ-19: the click redirect /k/<click_token>/<n>.
// Only an address stored on that message is ever a target: a stored URL is a 302 and counts one click per request; an
// unknown token, an index past the list, a malformed token or an attempt to name an outside URL is a 404 that counts
// nothing. The path is public (no login, no CSRF); a HEAD counts nothing. The campaign stats panel shows the counts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { isPublicPath } = await import('../src/security.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function campaignWithDrafts() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'click-owner@example.com', password: 'longenough123', workspaceName: 'WS click' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-click.example']);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const post = async (payload) => { const r = await b.post(`/crm/campaigns?format=json&project=${p.insertId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  for (const [name, email] of [['Pat Moore', 'pat@example.com'], ['Lee Carter', 'lee@example.com']]) {
    const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [workspaceId, p.insertId, name, email]);
    await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'granted',0,'test fixture')", [c.insertId, workspaceId, p.insertId, email]);
  }
  const k = await post({ action: 'save-campaign', name: 'Click test', subject: 'Hi', channel: 'email' });
  await post({ action: 'add-block', campaign_id: k.id, block_type: 'button', label: 'Book', url: 'https://example.com/book?src=email' });
  await post({ action: 'add-block', campaign_id: k.id, block_type: 'html', html: '<p><a href="https://example.org/two">two</a> <a href="mailto:office@example.com">mail</a></p>' });
  await post({ action: 'snapshot', campaign_id: k.id, confirm: '1' });
  const msgs = await q('SELECT id, click_token, link_urls, body_html FROM crm_messages WHERE campaign_id=? ORDER BY id', [k.id]);
  return { b, projectId: p.insertId, campaignId: k.id, msgs };
}
const get = (url, method = 'GET') => app.inject({ method, url });

test('/k/ is public in shape only: <32 hex>/<1-3 digits>', () => {
  const T = 'ab'.repeat(16);
  assert.equal(isPublicPath(`/k/${T}/0`), true);
  for (const p of [`/k/${T}`, `/k/${T}/x`, `/k/${T}/1234`, `/k/${T.toUpperCase()}/0`, `/k/${T}/0/https:/evil.example`]) assert.equal(isPublicPath(p), false, p);
});

test('stored URL: 302 to exactly that address, one click per request; open-redirect attempts and unknown tokens: 404', async () => {
  const { msgs, b, projectId, campaignId } = await campaignWithDrafts();
  assert.equal(msgs.length, 2);
  const m = msgs[0];
  assert.deepEqual(JSON.parse(m.link_urls), ['https://example.com/book?src=email', 'https://example.org/two'], 'only http(s) links are tracked; mailto stays direct');
  assert.ok(m.body_html.includes('href="mailto:office@example.com"'));
  // No session cookie at all: the redirect is public.
  let r = await get(`/k/${m.click_token}/0`);
  assert.equal(r.statusCode, 302, r.body);
  assert.equal(r.headers.location, 'https://example.com/book?src=email');
  assert.equal((await one('SELECT click_count FROM crm_messages WHERE id=?', [m.id])).click_count, 1);
  r = await get(`/k/${m.click_token}/1`);
  assert.equal(r.headers.location, 'https://example.org/two');
  assert.equal((await one('SELECT click_count, clicked_at FROM crm_messages WHERE id=?', [m.id])).click_count, 2, 'each request counts once');
  // A HEAD (link scanner) follows nothing and counts nothing.
  r = await get(`/k/${m.click_token}/0`, 'HEAD');
  assert.equal((await one('SELECT click_count FROM crm_messages WHERE id=?', [m.id])).click_count, 2);
  // Open-redirect and garbage attempts: never a Location, never a count.
  const bad = [
    `/k/${m.click_token}/2`, `/k/${m.click_token}/99`, `/k/${'0'.repeat(32)}/0`, `/k/${m.click_token.slice(1)}/0`, `/k/${m.click_token}/-1`,
    `/k/${m.click_token}/0?url=https://evil.example`, `/k/${m.click_token}/https%3A%2F%2Fevil.example`, `/k/${m.click_token}/0/..%2F..%2Fevil`,
  ];
  for (const u of bad) {
    const x = await get(u);
    if (u.includes('?url=')) { assert.equal(x.statusCode, 302, u); assert.equal(x.headers.location, 'https://example.com/book?src=email', 'a query cannot change the target'); continue; }
    // A shape that is not public goes to the login page (logged out); a public shape with no stored target is a 404.
    const toLogin = x.statusCode === 302 && String(x.headers.location || '').startsWith('/login');
    assert.ok(x.statusCode === 404 || x.statusCode === 401 || toLogin, `${u} -> ${x.statusCode} ${x.headers.location || ''}`);
    assert.ok(!x.headers.location || x.headers.location.startsWith('/login?'), `${u} redirected to ${x.headers.location}`);
  }
  assert.equal((await one('SELECT click_count FROM crm_messages WHERE id=?', [m.id])).click_count, 3, 'only the ?url= request (a valid link) counted');
  // A tampered stored list (not http(s)) is refused too: the redirect re-checks what it reads.
  await q('UPDATE crm_messages SET link_urls=? WHERE id=?', [JSON.stringify(['javascript:alert(1)', '//evil.example']), msgs[1].id]);
  for (const i of [0, 1]) assert.equal((await get(`/k/${msgs[1].click_token}/${i}`)).statusCode, 404);
  // Stats panel: the counts of messages that exist (nothing was sent).
  const json = (await b.get(`/crm/campaigns?format=json&project=${projectId}&preview=${campaignId}`)).json();
  assert.deepEqual(json.extra.stats, { messages: 2, sent: 0, opened: 0, clicks: 3, clickers: 1, tracked: 2 });
  const page = await b.get(`/crm/campaigns?project=${projectId}&preview=${campaignId}`);
  assert.match(page.body, /data-campaign-stats/);
  assert.match(page.body, /Sending is off, so nothing has been sent/);
});
