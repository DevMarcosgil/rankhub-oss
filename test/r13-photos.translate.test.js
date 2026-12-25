// test/r13-photos.translate.test.js — round 13, track 6 (CC #82): EN/ES translation of photo comments and job thread
// notes, on demand (POST), priced (cost shown first), cached per comment: the same comment in the same language comes
// back from field_ai_translations with no second model call. Money is masked before the text leaves for a role without
// money.view; commission lines are never translatable; assigned-only logins get 404 on other jobs. Stubbed Anthropic.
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

const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith('https://api.anthropic.com/')) {
    const body = JSON.parse(init.body); calls.push(body);
    return new Response(JSON.stringify({ model: 'claude-fable-5-1', stop_reason: 'end_turn', content: [{ type: 'text', text: `ES: ${body.messages[0].content}` }], usage: { input_tokens: 100, output_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, init);
};

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); calls.length = 0; });

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS translate' });
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'translate.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Zinnia Zelda' });
  const photo = await photos.insertPhoto(scope, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'before', thumb: JPEG });
  const comment = await photos.addComment(scope, { photo_id: photo.id, body: 'Ridge cap is cracked; extra $350 to replace.' });
  return { scope, pid: p.insertId, job, photo, comment, b: browser(userId, workspaceId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: browser(r.insertId, t.scope.workspaceId) };
}

test('photo page: Translate shows on each comment with its cost; GET makes no call', async () => {
  const t = await tenant();
  const r = await t.b.get(`/field/photo?project=${t.pid}&id=${t.photo.id}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.body.includes('name="action" value="translate-comment"'));
  assert.match(r.body, /title="Estimated cost: up to \$0\.\d+/);
  assert.equal(calls.length, 0);
});

test('a photo comment translates once; the second ask is served from the cache at no cost', async () => {
  const t = await tenant();
  const form = { project: String(t.pid), action: 'translate-comment', id: String(t.photo.id), comment_id: String(t.comment.id), to: 'es' };
  const r1 = await t.b.post('/field/photo', form);
  assert.equal(r1.statusCode, 200, r1.body);
  assert.match(r1.body, /Comment translated\. Cost \$0\.\d+/);
  assert.ok(r1.body.includes('ES: Ridge cap is cracked; extra $350 to replace.'), 'translation shown under the comment');
  const r2 = await t.b.post('/field/photo', form);
  assert.match(r2.body, /saved earlier; no new cost/);
  assert.equal(calls.length, 1, 'cached per comment');
  const rows = await q("SELECT source_kind, source_id, lang FROM field_ai_translations WHERE project_id=?", [t.pid]);
  assert.deepEqual(rows.map(x => [x.source_kind, Number(x.source_id), x.lang]), [['comment', Number(t.comment.id), 'es']]);
  const page = await t.b.get(`/field/photo?project=${t.pid}&id=${t.photo.id}`);
  assert.ok(page.body.includes('ES: Ridge cap is cracked'), 'the saved translation shows on later visits');
  // edited comment text = a new translation (the cache keys on the exact text)
  await q('UPDATE field_photo_comments SET body=? WHERE id=?', ['Ridge cap is cracked.', t.comment.id]);
  await t.b.post('/field/photo', form);
  assert.equal(calls.length, 2);
});

test('job thread on the Photo AI page: comments and notes translate; commission lines are not offered', async () => {
  const t = await tenant();
  const note = await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said) VALUES (?,?,?,'note',?)", [t.scope.workspaceId, t.pid, t.job.id, 'Crew starts Monday at 8.']);
  const comm = await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said) VALUES (?,?,?,'commission',?)", [t.scope.workspaceId, t.pid, t.job.id, 'Commission for Pat Pine: $500']);
  const page = await t.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}`);
  assert.ok(page.body.includes('Translate job thread comments and notes (2)'), page.body.slice(0, 200));
  assert.ok(page.body.includes(`value="log-${note.insertId}"`) && page.body.includes(`value="pc-${t.comment.id}"`));
  assert.ok(!page.body.includes(`value="log-${comm.insertId}"`), 'commission line not offered');
  const r = await t.b.post('/field/photo-ai', { project: String(t.pid), action: 'translate-thread', job_id: String(t.job.id), item: `log-${note.insertId}`, to: 'es' });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.body.includes('ES: Crew starts Monday at 8.'));
  const bad = await t.b.post('/field/photo-ai', { project: String(t.pid), action: 'translate-thread', job_id: String(t.job.id), item: `log-${comm.insertId}`, to: 'es' });
  assert.equal(bad.statusCode, 404, 'a commission line cannot be translated');
  assert.equal(calls.length, 1);
});

test('money is masked before the text leaves for a crew without money.view; assigned-only gets 404 elsewhere', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', ['jobs.view']);
  const r = await crew.b.post('/field/photo', { project: String(t.pid), action: 'translate-comment', id: String(t.photo.id), comment_id: String(t.comment.id), to: 'es' });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(!JSON.stringify(calls.at(-1)).includes('350'), 'the amount never left');
  assert.ok(r.body.includes('ES: Ridge cap is cracked; extra $*** to replace.'), 'the translation carries the masked amount');
  const other = await member(t, 'other@example.com', ['jobs.view', 'jobs.assigned_only']);
  const n = calls.length;
  const r2 = await other.b.post('/field/photo', { project: String(t.pid), action: 'translate-comment', id: String(t.photo.id), comment_id: String(t.comment.id), to: 'es' });
  assert.equal(r2.statusCode, 404);
  const r3 = await other.b.post('/field/photo-ai', { project: String(t.pid), action: 'translate-thread', item: `pc-${t.comment.id}`, to: 'es' });
  assert.equal(r3.statusCode, 404);
  assert.equal(calls.length, n, 'no spend on refused requests');
});
