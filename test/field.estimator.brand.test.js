// test/field.estimator.brand.test.js - R5b (migration 261): the optional look and blocks of an Instant Estimator page.
// Real app, real test database. Synthetic data only.
// MUST-FAIL fixtures: a color neither white nor black text can be read on, a malformed hex, no reviews stored (block hidden even
// when switched on), a non-Google / 3-star / other-workspace review, another workspace's person, calendar and showcase, a Crew
// role saving the options, an <img onerror> in a name / review / photo caption.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-brand-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const share = await import('../src/field/share.js');
const E = await import('../src/field/estimator.js');
const B = await import('../src/field/estimator-brand.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `Acme Roofing ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId, workspaceId, userId };
}
async function person(t, email, name, role = 'member') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, role]);
  return Number(r.insertId);
}
const anon = () => createBrowser(app);
const link = async (t) => E.createEstimator(t.scope, { name: 'Website estimate' });
const save = (t, id, over = {}) => B.saveBrand(t.scope, { id, ...over });
const review = (t, over = {}) => q('INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at, show_in_widget) VALUES (?,?,?,?,?,?,?,CURDATE(),?)',
  [t.workspaceId, t.pid, over.source || 'google', crypto.randomUUID(), over.author || 'Pat Painter', over.rating ?? 5, over.body ?? 'Fast, clean work on our roof.', over.show ?? 1]);
const calendar = (t, name = 'Roof visit') => q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?,?,'America/New_York','{}',?)",
  [t.workspaceId, t.pid, crypto.randomBytes(16).toString('hex'), name, crypto.randomBytes(32).toString('hex')]);

// ---------- defaults ----------
test('a new link shows no brand color and none of the four blocks, on the page and in the embed', async () => {
  const t = await tenant('default@brand.test'); const l = await link(t);
  const row = await one('SELECT * FROM field_estimators WHERE id=?', [l.id]);
  assert.equal(row.brand_color, null); assert.equal(row.show_team, 0); assert.equal(row.show_booking, 0); assert.equal(row.show_reviews, 0); assert.equal(row.show_showcase, 0);
  for (const url of [l.path, `${l.path}/embed`]) {
    const r = await anon().get(url);
    assert.equal(r.statusCode, 200, r.body);
    assert.doesNotMatch(r.body, /est-brand"|--est-brand:|id="est-(team|booking|reviews|showcase)"/);
  }
});

// ---------- brand color ----------
test('brand color: saved, applied through the CSS variable on the page and the embed, and a bad or unreadable color changes nothing', async () => {
  const t = await tenant('color@brand.test'); const l = await link(t);
  await save(t, l.id, { brand_color: '#0F6B5C' });
  for (const url of [l.path, `${l.path}/embed`]) {
    const r = await anon().get(url);
    assert.match(r.body, /style="--est-brand:#0f6b5c;--est-brand-text:#ffffff"/); assert.match(r.body, /est-brand/);
  }
  await save(t, l.id, { brand_color: '#ffd54a' });
  assert.match((await anon().get(l.path)).body, /--est-brand-text:#111111/);
  for (const bad of ['#7a7a7a', 'nope', '#12345', 'red;background:url(x)']) {
    await assert.rejects(save(t, l.id, { brand_color: bad }), (e) => e.statusCode === 400, bad);
  }
  assert.equal((await one('SELECT brand_color FROM field_estimators WHERE id=?', [l.id])).brand_color, '#ffd54a', 'a refused save left the saved color alone');
  await save(t, l.id, { brand_color: '' });
  assert.doesNotMatch((await anon().get(l.path)).body, /--est-brand:/);
  // A value written around the checks (a restored backup, a direct edit) still never reaches the page.
  await q("UPDATE field_estimators SET brand_color='#7a7a7a' WHERE id=?", [l.id]);
  assert.doesNotMatch((await anon().get(l.path)).body, /--est-brand:/);
});

// ---------- team block ----------
test('team block: shows the picked names and roles only, never an email; another workspace, a deactivated login and an over-long list are refused', async () => {
  const t = await tenant('team@brand.test'); const l = await link(t);
  const ann = await person(t, 'ann.secret@brand.test', 'Ann Estimator');
  const bob = await person(t, 'bob.secret@brand.test', '<img src=x onerror=alert(1)>');
  const other = await tenant('team-other@brand.test'); const intruder = await person(other, 'intruder@brand.test', 'Ivan Intruder');
  const role = await team.createRole(t.scope, { name: 'Senior estimator', permissions: ['jobs.view'] });
  await team.setUserRole(t.scope, { user_id: ann, role_id: role.id });

  await assert.rejects(save(t, l.id, { show_team: '1', [`team_${intruder}`]: '1' }), (e) => e.statusCode === 400 && /not on your team/.test(e.message));
  await assert.rejects(save(t, l.id, { show_team: '1' }), (e) => e.statusCode === 400 && /at least one/.test(e.message));
  const ids = []; for (let i = 0; i < 7; i += 1) ids.push(await person(t, `m${i}@brand.test`, `Member ${i}`));
  await assert.rejects(save(t, l.id, { show_team: '1', ...Object.fromEntries(ids.map((id) => [`team_${id}`, '1'])) }), (e) => e.statusCode === 400 && /at most 6/.test(e.message));

  await save(t, l.id, { show_team: '1', [`team_${ann}`]: '1', [`team_${bob}`]: '1' });
  const page = await anon().get(l.path);
  assert.match(page.body, /id="est-team"/); assert.match(page.body, /Ann Estimator/); assert.match(page.body, /Senior estimator/);
  assert.match(page.body, /&lt;img src=x onerror=alert\(1\)&gt;/); assert.doesNotMatch(page.body, /<img src=x/);
  assert.doesNotMatch(page.body, /secret@brand\.test/); assert.doesNotMatch(page.body, /Ivan Intruder/);
  await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [ann]);
  assert.doesNotMatch((await anon().get(l.path)).body, /Ann Estimator/, 'a deactivated login is not shown');
  await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [bob]);
  assert.doesNotMatch((await anon().get(l.path)).body, /id="est-team"/, 'nobody left to show: the block is not rendered');
});

// ---------- booking link ----------
test('booking link: the picked calendar shows as a link on the page and as plain text in the sandboxed embed; another workspace calendar is refused', async () => {
  const t = await tenant('book@brand.test'); const l = await link(t);
  const mine = await calendar(t, 'Roof visit'); const theirs = await calendar(await tenant('book-other@brand.test'), 'Theirs');
  await assert.rejects(save(t, l.id, { show_booking: '1', booking_calendar_id: String(theirs.insertId) }), (e) => e.statusCode === 400);
  await assert.rejects(save(t, l.id, { show_booking: '1' }), (e) => e.statusCode === 400);
  await save(t, l.id, { show_booking: '1', booking_calendar_id: String(mine.insertId) });
  const tok = (await one('SELECT token FROM crm_calendars WHERE id=?', [mine.insertId])).token;
  const page = await anon().get(l.path);
  assert.match(page.body, new RegExp(`<a class="btn" href="/b/${tok}">Book a time</a>`));
  const emb = await anon().get(`${l.path}/embed`);
  assert.match(emb.body, /id="est-booking"/); assert.doesNotMatch(emb.body, new RegExp(`href="/b/${tok}"`), 'the sandbox cannot open a link, so the embed shows text');
  assert.match(emb.body, new RegExp(`/b/${tok}`));
  await q('UPDATE crm_calendars SET active=0 WHERE id=?', [mine.insertId]);
  assert.doesNotMatch((await anon().get(l.path)).body, /id="est-booking"/, 'a paused calendar is not offered');
});

// ---------- reviews ----------
test('reviews: no stored Google reviews means the block is hidden even when switched on; only this workspace Google 4-5 star reviews that are set to show appear', async () => {
  const t = await tenant('rev@brand.test'); const l = await link(t);
  await save(t, l.id, { show_reviews: '1' });
  assert.doesNotMatch((await anon().get(l.path)).body, /id="est-reviews"/, 'nothing stored: hidden');
  const other = await tenant('rev-other@brand.test');
  await review(other, { author: 'Zed Other', body: 'Other workspace review.' });
  await review(t, { source: 'facebook', author: 'Fran Facebook', body: 'Not a Google review.' });
  await review(t, { rating: 3, author: 'Tom Three', body: 'Three stars.' });
  await review(t, { show: 0, author: 'Hal Hidden', body: 'Hidden in widget.' });
  await review(t, { body: '' , author: 'Empty Body' });
  assert.doesNotMatch((await anon().get(l.path)).body, /id="est-reviews"/, 'only reviews that do not qualify: still hidden');
  await review(t, { author: 'Hannah Pine Homeowner', rating: 5, body: 'Fast, clean work on our roof. <script>alert(1)</script>' });
  await review(t, { author: 'Ray Roof', rating: 4, body: 'Showed up on time.' });
  const page = await anon().get(l.path);
  assert.match(page.body, /id="est-reviews"/);
  assert.match(page.body, /Hannah H\./); assert.doesNotMatch(page.body, /Hannah Pine Homeowner/, 'first name and last initial, as the CRM widget does');
  assert.match(page.body, /Ray R\./);
  assert.match(page.body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/); assert.doesNotMatch(page.body, /<script>alert\(1\)/);
  for (const hidden of ['Zed Other', 'Fran Facebook', 'Tom Three', 'Hal Hidden', 'Empty Body']) assert.doesNotMatch(page.body, new RegExp(hidden), hidden);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_reviews')).n), 7, 'rendering a page never writes or fetches a review');
  // The block shows at most three.
  for (let i = 0; i < 4; i += 1) await review(t, { author: `Extra Person${i}`, body: `Extra ${i}` });
  assert.equal((((await anon().get(l.path)).body).match(/class="est-review"/g) || []).length, 3);
});

// ---------- showcase ----------
test('photo showcase: the picked showcase link shows its photos (thumbs only); a revoked, other-workspace or non-showcase link is refused or hidden', async () => {
  const t = await tenant('show@brand.test'); const l = await link(t);
  const job = await field.createJobTx(t.scope, { customer_name: 'Rita Roof', address: '1427 Maple Lane, Richmond, KY 40475' });
  const photo = async (caption) => (await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, caption) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.pid, job.id, crypto.randomUUID(), 'after', caption])).insertId;
  const empty = await share.createShareLink(t.scope, { kind: 'showcase', job_id: job.id, title: 'Empty showcase' });
  await assert.rejects(save(t, l.id, { show_showcase: '1' }), (e) => e.statusCode === 400);
  await save(t, l.id, { show_showcase: '1', showcase_link_id: String(empty.id) });
  assert.doesNotMatch((await anon().get(l.path)).body, /id="est-showcase"/, 'a showcase with no photos is hidden');

  const p1 = await photo('New <b>shingle</b> roof'); await photo('Flashing detail');
  const good = await share.createShareLink(t.scope, { kind: 'showcase', job_id: job.id, title: 'Recent roofs' });
  await save(t, l.id, { show_showcase: '1', showcase_link_id: String(good.id) });
  for (const url of [l.path, `${l.path}/embed`]) {
    const r = await anon().get(url);
    assert.match(r.body, /id="est-showcase"/); assert.match(r.body, /Recent roofs/);
    assert.match(r.body, new RegExp(`src="/s/${good.token}/thumb/${p1}"`));
    assert.doesNotMatch(r.body, /<b>shingle<\/b>/); assert.match(r.body, /&lt;b&gt;shingle&lt;\/b&gt;/);
    assert.doesNotMatch(r.body, /\/download\//, 'no original-file links');
  }

  const gallery = await share.createShareLink(t.scope, { kind: 'gallery', job_id: job.id, photo_ids: [p1] });
  await assert.rejects(save(t, l.id, { show_showcase: '1', showcase_link_id: String(gallery.id) }), (e) => e.statusCode === 400, 'a gallery link is not a showcase');
  const o = await tenant('show-other@brand.test');
  const oj = await field.createJobTx(o.scope, { customer_name: 'Other', address: '9 Elm St, Berea, KY 40403' });
  const theirs = await share.createShareLink(o.scope, { kind: 'showcase', job_id: oj.id, title: 'Theirs' });
  await assert.rejects(save(t, l.id, { show_showcase: '1', showcase_link_id: String(theirs.id) }), (e) => e.statusCode === 400);
  await share.revokeShareLink(t.scope, { id: good.id });
  assert.doesNotMatch((await anon().get(l.path)).body, /id="est-showcase"/, 'a revoked showcase disappears from the page');
});

// ---------- owner screen, permissions, embed rules ----------
test('owner screen: the Save page look form saves through the tool; Crew and view-only roles are refused and nothing changes', async () => {
  const t = await tenant('owner@brand.test'); const l = await link(t);
  const url = `/field/estimator?format=json&project=${t.pid}`;
  const ok1 = await t.b.post(url, { action: 'save-brand', id: String(l.id), brand_color: '#0f6b5c', show_reviews: '1' });
  assert.equal(ok1.statusCode, 200, ok1.body);
  const row = await one('SELECT brand_color, show_reviews, show_team FROM field_estimators WHERE id=?', [l.id]);
  assert.equal(row.brand_color, '#0f6b5c'); assert.equal(row.show_reviews, 1); assert.equal(row.show_team, 0);
  const html = await t.b.get(`/field/estimator?project=${t.pid}`);
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /Page look and extras/); assert.match(html.body, /value="#0f6b5c"/);
  const bad = await t.b.post(url, { action: 'save-brand', id: String(l.id), brand_color: '#7a7a7a' });
  assert.equal(bad.statusCode, 400, bad.body); assert.match(bad.json().error, /hard to read/);

  const mk = async (email, permissions) => {
    const uid = await person(t, email, 'Pat Pine');
    const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
    await team.setUserRole(t.scope, { user_id: uid, role_id: role.id });
    return createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
  };
  const crew = await mk('crew@brand.test', ['jobs.view']); const viewer = await mk('viewer@brand.test', ['jobs.view', 'money.view']);
  for (const b of [crew, viewer]) assert.equal((await b.post(url, { action: 'save-brand', id: String(l.id), brand_color: '#000000', show_team: '1' })).statusCode, 403);
  assert.equal((await one('SELECT brand_color FROM field_estimators WHERE id=?', [l.id])).brand_color, '#0f6b5c');
  const o = await tenant('owner-other@brand.test');
  const cross = await o.b.post(`/field/estimator?format=json&project=${o.pid}`, { action: 'save-brand', id: String(l.id), brand_color: '#000000' });
  assert.equal(cross.statusCode, 404, 'another workspace cannot change this link');
  assert.equal((await one('SELECT brand_color FROM field_estimators WHERE id=?', [l.id])).brand_color, '#0f6b5c');
});

test('embed rules from 258 stay intact with every block switched on: same CSP, no script, sandbox snippet unchanged', async () => {
  const t = await tenant('rules@brand.test'); const l = await link(t);
  const ann = await person(t, 'ann@brand.test', 'Ann Estimator'); const cal = await calendar(t);
  await review(t);
  await save(t, l.id, { brand_color: '#0f6b5c', show_team: '1', [`team_${ann}`]: '1', show_booking: '1', booking_calendar_id: String(cal.insertId), show_reviews: '1' });
  const emb = await anon().get(`${l.path}/embed`);
  assert.equal(emb.statusCode, 200, emb.body);
  assert.match(emb.headers['content-security-policy'], /default-src 'none'/); assert.match(emb.headers['content-security-policy'], /frame-ancestors \*/);
  assert.match(emb.headers['content-security-policy'], /form-action 'self'/); assert.match(emb.headers['content-security-policy'], /img-src 'self' data:/);
  assert.doesNotMatch(emb.body, /<script/i);
  assert.match(emb.body, /id="est-team"/); assert.match(emb.body, /id="est-reviews"/);
  const page = await anon().get(l.path);
  assert.equal(page.headers['content-security-policy'], "frame-ancestors 'self'");
  const { SANDBOX } = await import('../src/field/estimator-embed.js');
  assert.equal(SANDBOX, 'allow-forms allow-same-origin allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox');
});
