// test/r13-photos.social-drafts.test.js — round 13, track 6 (CC #92/#95): job photos -> social / GBP post DRAFTS.
// Through the real app with a stubbed network: the Anthropic API answers canned text (no key, no spend), and every other
// outbound call (Meta Graph, GoHighLevel) is recorded so the test proves nothing is published. Checks: the draft lands
// in social_posts as a draft with the image attached (a hosted thumbnail on a gallery share link), the publish gate runs
// with the project (a Acme Roofing caption stating 900100 is blocked), zero AI calls on GET, jobs.edit needed
// (a crew cannot), an assigned-only login cannot draft from a job it is not on. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
process.env.AI_INPUT_USD_PER_MILLION = '3';
process.env.AI_OUTPUT_USD_PER_MILLION = '15';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const photos = await import('../src/field/photos.js');

const anthropic = []; const other = [];
let reply = 'New architectural shingles on the front slope, with clean flashing at the chimney.';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.anthropic.com/')) {
    anthropic.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ model: 'claude-fable-5-1', stop_reason: 'end_turn', content: [{ type: 'text', text: reply }], usage: { input_tokens: 900, output_tokens: 80 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost)/.test(u)) return realFetch(url, init);
  other.push(u); // Meta Graph, GoHighLevel, anything else: recorded, never reached
  return new Response('{}', { status: 500 });
};

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); anthropic.length = 0; other.length = 0; reply = 'New architectural shingles on the front slope, with clean flashing at the chimney.'; });

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
async function tenant(domain = 'acmeroofing.example') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS social' });
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Roof brand', domain]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Zinnia Zelda' });
  const shot = (stage, extra = {}) => photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage, thumb: JPEG, caption: `${stage} shot`, ...extra });
  const before1 = await shot('before'); const after1 = await shot('after');
  return { scope, pid: p.insertId, job, before1, after1, shot, b: browser(userId, workspaceId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: browser(r.insertId, t.scope.workspaceId) };
}
const post = (u, path, fields) => u.b.post(path, fields);
const drafts = () => q('SELECT * FROM social_posts ORDER BY id');

test('GET pages show the draft form and cost, and never call the model', async () => {
  const t = await tenant();
  const photo = await t.b.get(`/field/photo?project=${t.pid}&id=${t.after1.id}`);
  assert.equal(photo.statusCode, 200, photo.body);
  assert.ok(photo.body.includes('Make a social draft'));
  const page = await t.b.get(`/field/photos?project=${t.pid}&job=${t.job.id}`);
  assert.ok(page.body.includes('Social draft from this job'));
  assert.match(page.body, /Estimated cost: up to \$0\.\d+/);
  assert.equal(anthropic.length, 0, 'zero AI calls on GET');
});

test('a draft from the job lands in Social > Poster with the before/after photos attached; nothing is published', async () => {
  const t = await tenant();
  await photos.createPair(t.scope, { before_photo_id: t.before1.id, after_photo_id: t.after1.id });
  const res = await post(t, '/field/photos', { project: String(t.pid), action: 'social-draft', job: String(t.job.id), channel: 'fb_group' });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.body, /Draft #\d+ saved in Social &gt; Poster with the photo attached\. Nothing was published\./);
  assert.equal(anthropic.length, 1, 'one AI call for the caption');
  const imgs = anthropic[0].messages[0].content.filter(c => c.type === 'image').length;
  assert.equal(imgs, 2, 'the pair thumbnails were read');
  assert.match(anthropic[0].system, /Claims register/);
  const [d] = await drafts();
  assert.equal(d.status, 'draft'); assert.equal(d.scheduled_at, null); assert.equal(d.channel, 'fb_group');
  assert.equal(d.source, 'field_photos');
  assert.match(d.source_ref, new RegExp(`^photos:${t.before1.id},${t.after1.id};share:\\d+$`));
  assert.match(d.media_url, new RegExp(`^http://localhost:3000/g/[0-9a-f]{32}/thumb/${t.before1.id}$`), 'image attached as a hosted thumbnail');
  assert.equal(d.body, reply);
  assert.equal(d.error, 'drafted from job photos; review before scheduling');
  // the attached image really is served (metadata-stripped thumb on the gallery link)
  const img = await createBrowser(app).get(new URL(d.media_url).pathname);
  assert.equal(img.statusCode, 200);
  assert.match(img.headers['content-type'], /image\/jpeg/);
  // the publish job only takes scheduled posts: run it and confirm the draft is untouched and no publisher was called
  await import('../src/jobs/social_publish.js');
  const jobs = await import('../src/jobs.js');
  await jobs.enqueue('social_publish', {}, { workspaceId: t.scope.workspaceId });
  await jobs.tick({ budgetMs: 5000, limit: 5 });
  assert.equal((await one('SELECT status FROM social_posts WHERE id=?', [d.id])).status, 'draft');
  assert.deepEqual(other, [], 'zero publish calls (Meta, GoHighLevel) through the fake transport');
  const poster = await t.b.get(`/social/poster?project=${t.pid}`);
  assert.ok(poster.body.includes('From job photos'), 'the Poster badges the draft source');
});

test('the publish gate runs with the project: a CRR caption stating 900100 is blocked (kept as a flagged draft)', async () => {
  const t = await tenant('acmeroofing.example');
  reply = 'Fresh roof done right. Ours is 900100, call us today.';
  const res = await post(t, '/field/photo', { project: String(t.pid), action: 'social-draft', id: String(t.after1.id), channel: 'facebook' });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.body, /the publish gate blocked it \([^)]*PQ-03/);
  const [d] = await drafts();
  assert.equal(d.status, 'draft');
  assert.match(d.error, /^blocked by publish gate: .*PQ-03/);
  assert.ok(d.media_url, 'still carries its image');
  // brand rules: profanity / religion / politics block too
  reply = 'Blessed to finish this roof, praise God.';
  await post(t, '/field/photo', { project: String(t.pid), action: 'social-draft', id: String(t.after1.id), channel: 'facebook' });
  const last = (await drafts()).pop();
  assert.match(last.error, /blocked by publish gate: .*SPL-B2/);
});

test('a typed caption makes no AI call; no image means no draft', async () => {
  const t = await tenant('example-roofing.example');
  const res = await post(t, '/field/photo', { project: String(t.pid), action: 'social-draft', id: String(t.after1.id), channel: 'facebook', caption: 'Gutters cleaned and re-hung on the north side.' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(anthropic.length, 0, 'typed caption: zero AI calls');
  assert.equal((await drafts())[0].body, 'Gutters cleaned and re-hung on the north side.');
  const bare = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), job_id: t.job.id, stage: 'after' }); // no thumb
  const r2 = await post(t, '/field/photo', { project: String(t.pid), action: 'social-draft', id: String(bare.id), channel: 'facebook', caption: 'x' });
  assert.equal(r2.statusCode, 409);
  assert.equal((await drafts()).length, 1, 'no draft without an image');
});

test('a crew (jobs.view) cannot make a draft; an assigned-only login cannot draft from another job', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', ['jobs.view']);
  const r = await post(crew, '/field/photo', { project: String(t.pid), action: 'social-draft', id: String(t.after1.id), channel: 'facebook' });
  assert.equal(r.statusCode, 403, r.body);
  const lead = await member(t, 'lead@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  const r2 = await post(lead, '/field/photos', { project: String(t.pid), action: 'social-draft', job: String(t.job.id), channel: 'facebook' });
  assert.equal(r2.statusCode, 404, 'unassigned job looks missing');
  const r3 = await post(lead, '/field/photo', { project: String(t.pid), action: 'social-draft', id: String(t.after1.id), channel: 'facebook' });
  assert.equal(r3.statusCode, 404, 'photo on an unassigned job');
  assert.equal(anthropic.length, 0, 'no AI spend on refused requests');
  assert.equal((await drafts()).length, 0);
});
