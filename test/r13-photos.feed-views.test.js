// test/r13-photos.feed-views.test.js — round 13, track 6: Feed views grid / list / timeline with the choice remembered
// per login and project (CC #23), and the Starred view listing starred jobs and photos (CC #7). Old view names still
// work (cards = grid, compact = list). Starring needs only jobs.view, but an assigned-only login can neither star nor
// see a job or photo it is not on. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const photos = await import('../src/field/photos.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS feed' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'feed.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const j1 = await field.createJobTx(scope, { customer_name: 'Ada Alder' });
  const j2 = await field.createJobTx(scope, { customer_name: 'Bo Birch' });
  const add = (job_id, caption, taken_at) => photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id, stage: 'before', thumb: JPEG, caption, taken_at });
  const p1 = await add(j1.id, 'Front slope', '2026-10-03T14:05:00Z');
  const p2 = await add(j2.id, 'Hail dents', '2026-10-04T18:30:00Z');
  return { scope, pid: p.insertId, j1, j2, p1, p2, userId, b: browser(userId, workspaceId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: browser(r.insertId, t.scope.workspaceId) };
}
const feedJson = async (u, qs = '') => (await u.b.get(`/field/feed?project=${u.pid ?? ''}${qs}&format=json`)).json().extra.feed;

test('grid, list and timeline render their own markup; the tabs offer all five views', async () => {
  const t = await tenant();
  const grid = (await t.b.get(`/field/feed?project=${t.pid}&view=grid`)).body;
  assert.match(grid, /class="feed feed-grid"/); assert.match(grid, /class="ph-cell feed-card"/);
  for (const label of ['Grid', 'List', 'Timeline', 'By user', 'Starred']) assert.ok(grid.includes(`>${label}</a>`), label);
  const list = (await t.b.get(`/field/feed?project=${t.pid}&view=list`)).body;
  assert.match(list, /class="feed feed-list"/); assert.match(list, /class="feed-row"/); assert.doesNotMatch(list, /feed-card/);
  const tl = (await t.b.get(`/field/feed?project=${t.pid}&view=timeline`)).body;
  assert.match(tl, /class="feed feed-timeline"/);
  assert.match(tl, /class="feed-tl-item" data-id="\d+"/);
  assert.ok(tl.includes('>14:30<') && tl.includes('>10:05<'), 'Eastern time of day on each item');
  assert.ok(tl.indexOf('2026-10-04') < tl.indexOf('2026-10-03'), 'newest day first');
  // legacy names map onto the new views
  assert.equal((await t.b.get(`/field/feed?project=${t.pid}&view=cards&format=json`)).json().extra.feed.view, 'grid');
  assert.equal((await t.b.get(`/field/feed?project=${t.pid}&view=compact&format=json`)).json().extra.feed.view, 'list');
});

test('the view choice is remembered per login and project', async () => {
  const t = await tenant();
  assert.equal((await t.b.get(`/field/feed?project=${t.pid}&format=json`)).json().extra.feed.view, 'grid', 'default');
  await t.b.get(`/field/feed?project=${t.pid}&view=timeline`);
  assert.equal((await t.b.get(`/field/feed?project=${t.pid}&format=json`)).json().extra.feed.view, 'timeline', 'remembered');
  assert.equal((await one("SELECT value FROM field_user_prefs WHERE user_id=? AND pref_key='feed_view'", [t.userId])).value, 'timeline');
  const other = await member(t, 'other@example.com', ['jobs.view']);
  assert.equal((await other.b.get(`/field/feed?project=${t.pid}&format=json`)).json().extra.feed.view, 'grid', 'another login keeps its own');
  await t.b.get(`/field/feed?project=${t.pid}&view=bogus`);
  assert.equal((await t.b.get(`/field/feed?project=${t.pid}&format=json`)).json().extra.feed.view, 'timeline', 'an unknown view changes nothing');
});

test('star a job (Feed) and a photo (photo page); the Starred view lists both; unstar removes', async () => {
  const t = await tenant();
  const s1 = await t.b.post('/field/feed', { project: String(t.pid), action: 'star', kind: 'job', id: String(t.j1.id), on: '1', view: 'grid' });
  assert.equal(s1.statusCode, 302, s1.body);
  assert.match(s1.headers.location, /^\/field\/feed\?project=\d+&view=grid&saved=star$/);
  const s2 = await t.b.post('/field/photo', { project: String(t.pid), action: 'star', id: String(t.p2.id), on: '1' });
  assert.equal(s2.statusCode, 302, s2.body);
  const photoPage = (await t.b.get(`/field/photo?project=${t.pid}&id=${t.p2.id}`)).body;
  assert.ok(photoPage.includes('★ Starred'));
  const starred = (await t.b.get(`/field/feed?project=${t.pid}&view=starred`)).body;
  assert.ok(starred.includes('Starred jobs') && starred.includes(t.j1.job_code), 'starred job listed');
  assert.ok(starred.includes('Hail dents'), 'starred photo listed');
  const f = (await t.b.get(`/field/feed?project=${t.pid}&view=starred&format=json`)).json().extra.feed;
  assert.deepEqual(f.starred.jobs.map(j => j.id), [Number(t.j1.id)]);
  assert.deepEqual(f.starred.photos.map(p => p.id), [Number(t.p2.id)]);
  await t.b.post('/field/feed', { project: String(t.pid), action: 'star', kind: 'job', id: String(t.j1.id), on: '0' });
  assert.equal((await t.b.get(`/field/feed?project=${t.pid}&view=starred&format=json`)).json().extra.feed.starred.jobs.length, 0);
  // a trashed photo drops out of Starred
  await photos.trashPhoto(t.scope, { id: t.p2.id });
  assert.equal((await t.b.get(`/field/feed?project=${t.pid}&view=starred&format=json`)).json().extra.feed.starred.photos.length, 0);
});

test('assigned-only: cannot star or see a job or photo it is not on', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.assigned_only']);
  await team.assign(t.scope, { job_id: t.j1.id, user_id: crew.userId });
  assert.equal((await crew.b.post('/field/feed', { project: String(t.pid), action: 'star', kind: 'job', id: String(t.j2.id), on: '1' })).statusCode, 404);
  assert.equal((await crew.b.post('/field/photo', { project: String(t.pid), action: 'star', id: String(t.p2.id), on: '1' })).statusCode, 404);
  assert.equal((await crew.b.post('/field/feed', { project: String(t.pid), action: 'star', kind: 'job', id: String(t.j1.id), on: '1' })).statusCode, 302);
  // a star left from before the assignment changed is not shown
  await q("INSERT INTO field_stars (workspace_id, project_id, user_id, kind, ref_id) VALUES (?,?,?,'photo',?)", [t.scope.workspaceId, t.pid, crew.userId, t.p2.id]);
  const f = (await crew.b.get(`/field/feed?project=${t.pid}&view=starred&format=json`)).json().extra.feed;
  assert.deepEqual(f.starred.jobs.map(j => j.id), [Number(t.j1.id)]);
  assert.deepEqual(f.starred.photos, []);
  const none = await member(t, 'none@example.com', []);
  assert.equal((await none.b.post('/field/feed', { project: String(t.pid), action: 'star', kind: 'job', id: String(t.j1.id) })).statusCode, 403);
});
