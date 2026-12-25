// test/r13-photos.money-mask.test.js — round 13, track 6 review blockers (PR #134).
//   1. Saved translations made by an owner (money.view) never show their dollar amounts to a crew without money.view:
//      not under the job thread on the Photo AI page, not in its recent-translations table, not under the comment on
//      the photo page. Masked at read time (photo-ai-runs translationsFor / listTranslations).
//   2. AI checklist/to-do proposals made by an owner are masked at read time for a crew without money.view.
//   3. Document scan refuses a page whose header claims more pixels than the PNG cap BEFORE pdf-lib decodes it (a tiny
//      PNG can claim 10000 x 10000 and stall the event loop for seconds); an oversized JPEG header is refused too.
// Stubbed Anthropic API (no key, no spend). Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
process.env.AI_INPUT_USD_PER_MILLION = '3';
process.env.AI_OUTPUT_USD_PER_MILLION = '15';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const photos = await import('../src/field/photos.js');
const detail = await import('../src/field/photos-detail.js');

let reply = null; // null = echo the text back as a "translation"
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith('https://api.anthropic.com/')) {
    const body = JSON.parse(init.body);
    const text = reply ?? `ES: ${body.messages[0].content}`;
    return new Response(JSON.stringify({ model: 'claude-fable-5-1', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, init);
};

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); reply = null; });

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS mask' });
  await q("UPDATE workspaces SET plan='internal' WHERE id=?", [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'mask.example']);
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

test('blocker 1: an owner translation never shows its amounts to a crew without money.view', async () => {
  const t = await tenant();
  const note = await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said) VALUES (?,?,?,'note',?)", [t.scope.workspaceId, t.pid, t.job.id, 'Supplement approved for $4,250 extra.']);
  const r1 = await t.b.post('/field/photo-ai', { project: String(t.pid), action: 'translate-thread', job_id: String(t.job.id), item: `log-${note.insertId}`, to: 'es' });
  assert.equal(r1.statusCode, 200, r1.body);
  assert.ok(r1.body.includes('ES: Supplement approved for $4,250 extra.'), 'the owner sees the full translation');
  const r2 = await t.b.post('/field/photo', { project: String(t.pid), action: 'translate-comment', id: String(t.photo.id), comment_id: String(t.comment.id), to: 'es' });
  assert.equal(r2.statusCode, 200, r2.body);
  assert.ok(r2.body.includes('ES: Ridge cap is cracked; extra $350 to replace.'));

  const crew = await member(t, 'crew@example.com', ['jobs.view']);
  const page = await crew.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 300));
  assert.ok(page.body.includes('ES: Supplement approved for $*** extra.'), 'the translation is still shown, masked');
  assert.ok(!page.body.includes('4,250'), 'note translation amount leaked on the Photo AI page');
  assert.ok(!page.body.includes('$350'), 'comment translation amount leaked on the Photo AI page');
  const photoPage = await crew.b.get(`/field/photo?project=${t.pid}&id=${t.photo.id}`);
  assert.equal(photoPage.statusCode, 200);
  assert.ok(photoPage.body.includes('ES: Ridge cap is cracked; extra $*** to replace.'), 'masked translation under the comment');
  assert.ok(!photoPage.body.includes('ES: Ridge cap is cracked; extra $350'), 'comment translation amount leaked on the photo page'); // the original comment itself is shown as typed there (pre-existing)
});

test('blocker 2: an owner AI proposal is masked for a crew without money.view', async () => {
  const t = await tenant();
  reply = '["Collect the $7,800 deposit", "Photo the ridge vent after install"]';
  const r = await t.b.post('/field/photo-ai', { project: String(t.pid), action: 'propose', job_id: String(t.job.id), kind: 'tasks' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.ok(r.body.includes('Collect the $7,800 deposit'), 'the owner sees the amount');
  const crew = await member(t, 'crew@example.com', ['jobs.view']);
  const page = await crew.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}`);
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('Collect the $*** deposit'), 'the proposal still shows, masked');
  assert.ok(!page.body.includes('7,800'), 'proposal amount leaked to the crew');
  const owner = await t.b.get(`/field/photo-ai?project=${t.pid}&job_id=${t.job.id}`);
  assert.ok(owner.body.includes('Collect the $7,800 deposit'), 'money.view still sees it');
});

function crcTable() { const tb = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; tb[n] = c >>> 0; } return tb; }
const CRC = crcTable();
const crc = b => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); }
function grayPng(w, h) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  const idat = zlib.deflateSync(Buffer.alloc((w + 1) * h), { level: 9 });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

test('blocker 3: a PNG bomb page is refused from its header before decoding; an oversized JPEG header too', async () => {
  const bomb = grayPng(5000, 5000); // 25 M pixels, a few KB on the wire
  assert.ok(bomb.length < 200 * 1024, `fixture is small (${bomb.length} bytes)`);
  const t0 = Date.now();
  await assert.rejects(detail.scanToPdf([bomb]), e => e.statusCode === 413 && /too large|pixels/i.test(e.message), 'PNG bomb must be refused');
  assert.ok(Date.now() - t0 < 1500, `refused quickly (${Date.now() - t0} ms)`);
  // SOI + SOF0 claiming 6000 x 6000, then EOI
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x17, 0x70, 0x17, 0x70, 0x01, 0x01, 0x11, 0x00]);
  const bigJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]), sof, Buffer.from([0xff, 0xd9])]);
  await assert.rejects(detail.scanToPdf([bigJpeg]), e => e.statusCode === 413, 'oversized JPEG header must be refused');
  // a normal small PNG page still works
  const pdf = await detail.scanToPdf([grayPng(40, 50)]);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});

test('non-blocking: purging a job also removes the stars on it and on its photos', async () => {
  const t = await tenant();
  const feed = await import('../src/field/photos-feed.js');
  const org = await import('../src/field/jobs-org.js');
  await feed.setStar(t.scope, { kind: 'job', id: t.job.id });
  await feed.setStar(t.scope, { kind: 'photo', id: t.photo.id });
  const count = async () => Number((await q('SELECT COUNT(*) AS n FROM field_stars WHERE project_id=?', [t.pid]))[0].n);
  assert.equal(await count(), 2);
  await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=?', [t.job.id]);
  await org.purgeJob({ ...t.scope, role: 'owner' }, { job_id: t.job.id });
  assert.equal(await count(), 0, 'stars left behind after purge');
});
