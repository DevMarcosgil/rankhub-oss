// test/r13-photos.zip.test.js — round 13, track 6 (CC #45/#46): bulk photo download as one ZIP.
// Our own store-only writer (src/field/zip.js): every CRC32 checks out with an independent reader, names follow the
// <job id>_<tags>_<date>_<photo id>.<ext> template, every file is a metadata-stripped copy (the GPS-tagged original
// leaves without its EXIF), trashed photos stay out, caps answer 413 before a byte is sent, and an assigned-only crew
// cannot zip a job (or photo) it is not on (404). Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r13-zip-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const photos = await import('../src/field/photos.js');
const zip = await import('../src/field/zip.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

// ---------- fixtures ----------
const seg = (marker, payload) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
function exifGps() {
  const t = Buffer.alloc(80);
  t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4); t.writeUInt16LE(1, 8);
  t.writeUInt16LE(0x8825, 10); t.writeUInt16LE(4, 12); t.writeUInt32LE(1, 14); t.writeUInt32LE(26, 18); t.writeUInt32LE(0, 22);
  t.writeUInt16LE(1, 26); t.writeUInt16LE(0x0001, 28); t.writeUInt16LE(2, 30); t.writeUInt32LE(2, 32); t.write('N\0', 36, 'latin1'); t.writeUInt32LE(0, 40);
  t.write('GPSSECRET37.7461', 44, 'latin1');
  return seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]));
}
const APP0 = seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'));
const DQT = seg(0xdb, Buffer.alloc(65, 1));
const scanSeg = (salt = 0) => Buffer.concat([seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, salt & 0xff, (salt >> 8) & 0xff, 0x56]), Buffer.from([0xff, 0xd9])]);
const gpsJpeg = (salt = 0) => Buffer.concat([Buffer.from([0xff, 0xd8]), APP0, exifGps(), DQT, scanSeg(salt)]);
const cleanJpeg = (salt = 0) => Buffer.concat([Buffer.from([0xff, 0xd8]), APP0, DQT, scanSeg(salt)]);
const hasGps = (buf) => Buffer.from(buf).includes('GPSSECRET') || Buffer.from(buf).includes(Buffer.from('Exif\0\0', 'latin1'));

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
let salt = 1;
async function upload(u, pid, fields = {}, { original = cleanJpeg(salt++), thumb = cleanJpeg(0) } = {}) {
  const m = multipart({ client_uuid: crypto.randomUUID(), ...fields }, [{ name: 'original', filename: 'IMG.jpg', type: 'image/jpeg', data: original }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: thumb }]);
  const r = await u.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${pid}`, payload: m.payload, headers: m.headers });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().id;
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS zip' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'zip.example']);
  return { scope: { workspaceId, projectId: p.insertId, userId }, pid: p.insertId, b: browser(userId, workspaceId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: browser(r.insertId, t.scope.workspaceId) };
}
const get = (u, url) => u.b.request({ method: 'GET', url });

// An independent reader: walks the local headers front to back (not our readZip) and recomputes CRC32 with zlib.
function walkLocal(buf) {
  const out = []; let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8); const crc = buf.readUInt32LE(p + 14); const size = buf.readUInt32LE(p + 18);
    const n = buf.readUInt16LE(p + 26); const x = buf.readUInt16LE(p + 28);
    const name = buf.subarray(p + 30, p + 30 + n).toString('utf8'); const data = buf.subarray(p + 30 + n + x, p + 30 + n + x + size);
    out.push({ name, method, crcOk: zlib.crc32(data) === crc, data });
    p += 30 + n + x + size;
  }
  assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central directory follows the last entry');
  return out;
}

test('writer: store-only entries, CRC32 verified by two readers, refuses unsafe names and the byte cap', async () => {
  const buf = await zip.zipStoreBuffer([{ name: 'a.txt', data: 'hello' }, { name: 'dir/b.bin', data: crypto.randomBytes(5000) }, { name: 'ünï.jpg', data: cleanJpeg(3) }]);
  const mine = zip.readZip(buf);
  assert.deepEqual(mine.map(e => e.name), ['a.txt', 'dir/b.bin', 'ünï.jpg']);
  assert.ok(mine.every(e => e.crcOk), 'our reader: every CRC matches');
  const theirs = walkLocal(buf);
  assert.ok(theirs.every(e => e.method === 0 && e.crcOk), 'independent reader: stored, CRC matches');
  assert.equal(mine[0].data.toString(), 'hello');
  const bad = Buffer.from(buf); bad[30 + 5 + 1] ^= 0xff; // flip a byte inside a.txt's data
  assert.equal(zip.readZip(bad)[0].crcOk, false, 'fixture that must fail: a corrupted entry fails its CRC');
  await assert.rejects(zip.zipStoreBuffer([{ name: '../evil', data: 'x' }]), /Invalid zip entry name/);
  await assert.rejects(zip.zipStoreBuffer([{ name: 'a', data: Buffer.alloc(200) }, { name: 'b', data: Buffer.alloc(200) }], { maxBytes: 300 }), /pick fewer photos/);
});

test('photos.zip: names follow the tag template, the GPS original leaves stripped, trashed photos stay out', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Ada Alder' });
  const a = await upload(t, t.pid, { job_id: job.id, stage: 'before', taken_at: '2026-10-03T15:00:00Z', lat: '37.74', lng: '-84.29' }, { original: gpsJpeg(9) });
  const b = await upload(t, t.pid, { job_id: job.id, stage: 'after', taken_at: '2026-10-04T15:00:00Z' });
  const c = await upload(t, t.pid, { job_id: job.id, stage: 'during' });
  const roof = await photos.upsertTag(t.scope, { name: 'Roof' }); const dmg = await photos.upsertTag(t.scope, { name: 'Hail Damage' });
  await photos.tagPhotos(t.scope, { ids: [a], tag_ids: [roof.id, dmg.id] });
  await photos.trashPhoto(t.scope, { id: c });
  const stored = await one('SELECT storage_path FROM field_photos WHERE id=?', [a]);
  assert.ok(hasGps(fs.readFileSync(stored.storage_path)), 'fixture: the stored original carries EXIF GPS');

  const r = await get(t, `/api/v1/field/photos.zip?project=${t.pid}&job_id=${job.id}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.headers['content-type'], /application\/zip/);
  assert.match(r.headers['content-disposition'], new RegExp(`attachment; filename="photos_${job.job_code}_\\d{4}-\\d{2}-\\d{2}\\.zip"`));
  const entries = walkLocal(r.rawPayload);
  assert.ok(zip.readZip(r.rawPayload).every(e => e.crcOk));
  assert.deepEqual(entries.map(e => e.name).sort(), [`${job.job_code}_Hail-Damage-Roof_2026-10-03_${a}.jpg`, `${job.job_code}_after_2026-10-04_${b}.jpg`].sort());
  assert.ok(entries.every(e => e.crcOk && e.method === 0));
  for (const e of entries) assert.equal(hasGps(e.data), false, `${e.name}: no EXIF/GPS inside the file`);
  assert.equal(entries.find(e => e.name.endsWith(`_${a}.jpg`)).data.subarray(0, 2).toString('hex'), 'ffd8', 'still a JPEG');

  // explicit ids keep their order; a trashed id is left out
  const two = walkLocal((await get(t, `/api/v1/field/photos.zip?project=${t.pid}&ids=${b},${a},${c}`)).rawPayload);
  assert.deepEqual(two.map(e => e.name.split('_').pop()), [`${b}.jpg`, `${a}.jpg`]);
});

test('photos.zip: caps answer 413 before streaming; nothing to send is a 404', async () => {
  const t = await tenant();
  const ids = Array.from({ length: zip.ZIP_MAX_PHOTOS + 1 }, (_, i) => i + 1).join(',');
  const r = await get(t, `/api/v1/field/photos.zip?project=${t.pid}&ids=${ids}`);
  assert.equal(r.statusCode, 413, r.body);
  assert.match(r.json().message, /At most 500 photos/);
  const job = await field.createJobTx(t.scope, { customer_name: 'Bo Birch' });
  const id = await upload(t, t.pid, { job_id: job.id });
  await q('UPDATE field_photos SET bytes=? WHERE id=?', [zip.ZIP_MAX_BYTES + 1, id]);
  const big = await get(t, `/api/v1/field/photos.zip?project=${t.pid}&job_id=${job.id}`);
  assert.equal(big.statusCode, 413);
  const empty = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar' });
  assert.equal((await get(t, `/api/v1/field/photos.zip?project=${t.pid}&job_id=${empty.id}`)).statusCode, 404);
});

test('photos.zip: an assigned-only crew zips its own job; an unassigned job or photo is a 404; no jobs.view is a 403', async () => {
  const t = await tenant();
  const mine = await field.createJobTx(t.scope, { customer_name: 'Dee Dogwood' });
  const other = await field.createJobTx(t.scope, { customer_name: 'Eve Elm' });
  const m1 = await upload(t, t.pid, { job_id: mine.id });
  const o1 = await upload(t, t.pid, { job_id: other.id });
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.assigned_only']);
  await team.assign(t.scope, { job_id: mine.id, user_id: crew.userId });
  const okZip = await get(crew, `/api/v1/field/photos.zip?project=${t.pid}&job_id=${mine.id}`);
  assert.equal(okZip.statusCode, 200, okZip.body);
  assert.deepEqual(walkLocal(okZip.rawPayload).map(e => e.name.split('_').pop()), [`${m1}.jpg`]);
  assert.equal((await get(crew, `/api/v1/field/photos.zip?project=${t.pid}&job_id=${other.id}`)).statusCode, 404, 'unassigned job');
  assert.equal((await get(crew, `/api/v1/field/photos.zip?project=${t.pid}&ids=${o1}`)).statusCode, 404, 'photo on an unassigned job');
  assert.equal((await get(crew, `/api/v1/field/photos.zip?project=${t.pid}&ids=${m1},${o1}`)).statusCode, 404, 'one hidden photo spoils the batch');
  const all = walkLocal((await get(crew, `/api/v1/field/photos.zip?project=${t.pid}`)).rawPayload);
  assert.deepEqual(all.map(e => e.name.split('_').pop()), [`${m1}.jpg`], 'no filter: only photos the crew may see');
  const none = await member(t, 'none@example.com', []);
  assert.equal((await get(none, `/api/v1/field/photos.zip?project=${t.pid}&job_id=${mine.id}`)).statusCode, 403);
});

test('the Photos page links the ZIP for its filter', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Fay Fir' });
  await upload(t, t.pid, { job_id: job.id, stage: 'after' });
  const page = await get(t, `/field/photos?project=${t.pid}&job=${job.id}&stage=after`);
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes(`/api/v1/field/photos.zip?project=${t.pid}&amp;job_id=${job.id}&amp;stage=after`), 'Download ZIP link carries the filter');
});
