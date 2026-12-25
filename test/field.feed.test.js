// test/field.feed.test.js — /field/feed: grouping, filters, search, view toggle, recap opt-in (lane 3).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
async function tenant(email = 'a@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'brand.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { scope, b, pid: p.insertId, email };
}
const add = (scope, o = {}) => photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), thumb: JPEG, ...o });

test('feed: 200, grouped by job and day, header counts, thumbs via the thumb route', async () => {
  const t = await tenant();
  const j1 = await field.createJobTx(t.scope, { customer_name: 'Russ Smith', address: '1 Main St' });
  const j2 = await field.createJobTx(t.scope, { customer_name: 'Ann Lee', address: '9 Oak Ave' });
  await add(t.scope, { job_id: j1.id, stage: 'before', caption: 'Front slope' });
  await add(t.scope, { job_id: j1.id, stage: 'after', caption: 'Ridge cap' });
  await add(t.scope, { job_id: j2.id, kind: 'video', caption: 'Walkthrough' });
  const r = await t.b.get(`/field/feed?project=${t.pid}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /class="feed-group"/);
  assert.equal((r.body.match(/class="feed-group"/g) || []).length, 2); // two jobs, one day each
  assert.ok(r.body.includes(j1.job_code) && r.body.includes(j2.job_code));
  assert.match(r.body, /\/api\/v1\/field\/photos\/\d+\/thumb/);
  const vm = (await t.b.get(`/field/feed?project=${t.pid}&format=json`)).json();
  const kp = Object.fromEntries(vm.kpis.map(k => [k.label, k.value]));
  assert.equal(kp['Photos today'], 2);
  assert.equal(kp['Videos today'], 1);
});

test('feed: filters narrow results (stage, job, tag) and search matches caption, tag, job code, address', async () => {
  const t = await tenant();
  const j1 = await field.createJobTx(t.scope, { customer_name: 'Russ Smith', address: '1 Main St' });
  const j2 = await field.createJobTx(t.scope, { customer_name: 'Ann Lee', address: '9 Oak Ave' });
  const a = await add(t.scope, { job_id: j1.id, stage: 'before', caption: 'Front slope' });
  await add(t.scope, { job_id: j1.id, stage: 'after', caption: 'Ridge cap' });
  await add(t.scope, { job_id: j2.id, stage: 'damage', caption: 'Hail dents' });
  const dmg = (await photos.listTags(t.scope)).find(x => x.name === 'Damage');
  await photos.tagPhotos(t.scope, { ids: [a.id], tag_ids: [dmg.id] });
  const items = async (qs) => (await t.b.get(`/field/feed?project=${t.pid}&format=json&${qs}`)).json().extra.feed.items.map(i => i.caption).sort();
  assert.deepEqual(await items(''), ['Front slope', 'Hail dents', 'Ridge cap']);
  assert.deepEqual(await items('stage=after'), ['Ridge cap']);
  assert.deepEqual(await items(`job=${j2.id}`), ['Hail dents']);
  assert.deepEqual(await items('tag=Damage'), ['Front slope']);
  assert.deepEqual(await items('q=Hail'), ['Hail dents']);
  assert.deepEqual(await items(`q=${encodeURIComponent('9 Oak')}`), ['Hail dents']);
  assert.deepEqual(await items(`q=${encodeURIComponent(j1.job_code)}`), ['Front slope', 'Ridge cap']);
  assert.deepEqual(await items('q=Damage'), ['Front slope']); // tag name
  assert.deepEqual(await items('from=2000-01-01&to=2000-01-02'), []);
  assert.deepEqual(await items(`user=${t.scope.userId}`), ['Front slope', 'Hail dents', 'Ridge cap']);
});

test('feed: the view toggle changes the markup', async () => {
  const t = await tenant();
  const j = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  await add(t.scope, { job_id: j.id, caption: 'Front slope' });
  const cards = (await t.b.get(`/field/feed?project=${t.pid}&view=cards`)).body;
  const compact = (await t.b.get(`/field/feed?project=${t.pid}&view=compact`)).body;
  const byUser = (await t.b.get(`/field/feed?project=${t.pid}&view=user`)).body;
  assert.match(cards, /class="ph-cell feed-card"/);
  assert.doesNotMatch(cards, /class="feed-row"/);
  assert.match(compact, /class="feed-row"/);
  assert.doesNotMatch(compact, /feed-card/);
  assert.match(byUser, /class="feed feed-user"/);
  assert.ok(byUser.includes('a@example.com') || byUser.includes('Front slope'));
});

test('feed: pagination follows the store cursor', async () => {
  const t = await tenant();
  for (let i = 0; i < 62; i++) await add(t.scope, { caption: `p${i}` });
  const first = (await t.b.get(`/field/feed?project=${t.pid}&format=json`)).json().extra.feed;
  assert.equal(first.items.length, 60);
  assert.ok(first.next);
  const second = (await t.b.get(`/field/feed?project=${t.pid}&format=json&cursor=${first.next}`)).json().extra.feed;
  assert.equal(second.items.length, 2);
  assert.equal(second.next, null);
});

test('recap opt-in: the toggle adds and removes the signed-in email under projects.settings.field.recap_email', async () => {
  const t = await tenant();
  await q('UPDATE projects SET settings=? WHERE id=?', [JSON.stringify({ rank_schedule: 'off' }), t.pid]);
  const key = async () => { const v = (await one('SELECT settings FROM projects WHERE id=?', [t.pid])).settings; return typeof v === 'string' ? JSON.parse(v) : v; };
  let off = (await t.b.get(`/field/feed?project=${t.pid}&format=json`)).json().extra.feed.recap;
  assert.equal(off.on, false);
  const on = await t.b.post(`/api/v1/field/recap?project=${t.pid}`, { on: true });
  assert.equal(on.statusCode, 200, on.body);
  let s = await key();
  assert.deepEqual(s.field.recap_email, [t.email]);
  assert.equal(s.rank_schedule, 'off'); // other keys kept
  assert.equal((await t.b.get(`/field/feed?project=${t.pid}&format=json`)).json().extra.feed.recap.on, true);
  assert.match((await t.b.get(`/field/feed?project=${t.pid}`)).body, /id="recap-toggle"[^>]*checked/);
  await t.b.post(`/api/v1/field/recap?project=${t.pid}`, { on: true }); // idempotent
  assert.deepEqual((await key()).field.recap_email, [t.email]);
  const rm = await t.b.post(`/api/v1/field/recap?project=${t.pid}`, { on: false });
  assert.equal(rm.statusCode, 200);
  assert.deepEqual((await key()).field.recap_email, []);
});
