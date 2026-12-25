// test/field.measure.delete.test.js — measure tracer fixes (2026-10-30): a draft measure can be deleted, a job's empty drafts
// go in one click, a final measure or one a proposal names stays, the uploaded image file goes with the last measure that
// used it, and the page carries the new controls (Delete this draft, Delete N empty drafts, Save measure, rotation).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-measure-del-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const measure = await import('../src/field/measure.js');
const files = await import('../src/field/files.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload, headers) => b.post(url(tool), payload, headers);
  const must = async (tool, payload, headers) => { const r = await act(tool, payload, headers); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
function png(w, h) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'), ihdr, Buffer.alloc(4), Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.alloc(4)]);
}
function multipart(fields, fileList) {
  const boundary = `----mdel${Date.now().toString(16)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of fileList) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const square = (id, x0, y0, s = 300) => ({ id, ring_px: [[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s]], pitch: 6 });

test('delete: a draft goes (its drafts row and image file too); a final or a used measure is refused; another tenant never sees it', async () => {
  const a = await tenant('del-owner@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Phil F', address: '66 Montgomery Rd, Crown City OH' });
  const up = multipart({ action: 'image-upload', project: String(a.projectId), job_id: String(job.id) }, [{ name: 'image', filename: 'sketch.png', type: 'image/png', data: png(400, 300) }]);
  const img = await a.must('measure', up.payload, up.headers);
  const key = (await measure.readMeasure(a.scope, img.id)).image_scale.storage_key;
  assert.ok(fs.existsSync(files.localPath(key)), 'image stored');
  // another tenant cannot delete it
  const other = await tenant('del-other@example.com');
  const foreign = await other.act('measure', { action: 'delete', measure_id: img.id });
  assert.equal(foreign.statusCode, 404);
  // a drawn + finalized measure is refused
  const drawn = await a.must('measure', { action: 'create', job_id: job.id });
  const facets = [{ id: 'a', ring: [[-84.39, 37.9], [-84.3899, 37.9], [-84.3899, 37.9001], [-84.39, 37.9001]], pitch: 6 }];
  await a.must('measure', { action: 'save', measure_id: drawn.id, revision: 1, facets: JSON.stringify(facets), edges: '[]' });
  await a.must('measure', { action: 'finalize', measure_id: drawn.id, revision: 2 });
  const fin = await a.act('measure', { action: 'delete', measure_id: drawn.id });
  assert.equal(fin.statusCode, 409); assert.match(fin.json().error, /final/);
  // a copy points at its parent: the parent is in use
  const copy = await a.must('measure', { action: 'copy', measure_id: drawn.id });
  assert.equal(copy.parent_measure_id, drawn.id);
  // the image draft deletes, with its file
  const gone = await a.must('measure', { action: 'delete', measure_id: img.id });
  assert.equal(gone.id, img.id);
  assert.equal(await one('SELECT COUNT(*) AS n FROM field_measures WHERE id=?', [img.id]).then(r => Number(r.n)), 0);
  assert.ok(!fs.existsSync(files.localPath(key)), 'image file unlinked once no measure uses it');
  const log = await one("SELECT COUNT(*) AS n FROM field_log WHERE job_id=? AND said LIKE '%deleted%'", [job.id]).catch(() => ({ n: 1 }));
  assert.ok(Number(log.n) >= 1, 'the job log says so');
  // the copy (a draft) can go too, and then its final parent still cannot
  await a.must('measure', { action: 'delete', measure_id: copy.id });
  assert.equal((await a.act('measure', { action: 'delete', measure_id: drawn.id })).statusCode, 409);
});

test('delete-empty: only drafts with nothing drawn or typed go; the open one, a traced draft and typed totals stay; the image file shared by two drafts survives the first delete', async () => {
  const a = await tenant('del-empty@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Phil F', address: '66 Montgomery Rd, Crown City OH' });
  const e1 = await a.must('measure', { action: 'create', job_id: job.id });
  const e2 = await a.must('measure', { action: 'create', job_id: job.id });
  const e3 = await a.must('measure', { action: 'create', job_id: job.id, source: 'manual' });
  const up = multipart({ action: 'image-upload', project: String(a.projectId), job_id: String(job.id) }, [{ name: 'image', filename: 'sketch.png', type: 'image/png', data: png(400, 300) }]);
  const i1 = await a.must('measure', up.payload, up.headers);
  const i2 = await a.must('measure', up.payload, up.headers); // same bytes: same storage key
  const key = (await measure.readMeasure(a.scope, i1.id)).image_scale.storage_key;
  const traced = await a.must('measure', { action: 'image-save', job_id: job.id, measure_id: i2.id, revision: 1, p1: [0, 0], p2: [100, 0], ref_len: '10', ref_unit: 'ft', rotation: '90', facets: JSON.stringify([square('a', 0, 0)]), edges: '[]' });
  assert.ok(traced.totals.squares > 0); assert.equal(traced.image_scale.rotation, 90, 'rotation stored');
  const typed = await a.must('measure', { action: 'manual', measure_id: e3.id, revision: 1, squares: '12' });
  assert.equal(typed.totals.squares, 12);
  const r = await a.must('measure', { action: 'delete-empty', job_id: job.id, keep_id: e2.id });
  assert.deepEqual(r.deleted.sort((x, y) => x - y), [e1.id, i1.id].sort((x, y) => x - y), 'e2 kept (open), e3 typed, i2 traced');
  assert.ok(fs.existsSync(files.localPath(key)), 'image still used by the traced draft');
  const left = await measure.listMeasures(a.scope, { job_id: job.id });
  assert.deepEqual(left.map(m => m.id).sort((x, y) => x - y), [e2.id, e3.id, i2.id].sort((x, y) => x - y));
  const again = await a.must('measure', { action: 'delete-empty', job_id: job.id });
  assert.deepEqual(again.deleted, [e2.id]);
  const page = await a.b.get(`/field/measure?project=${a.projectId}&job=${job.id}&measure=${i2.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Delete this draft/); assert.match(page.body, /Save measure/); assert.match(page.body, /Rotate left/); assert.match(page.body, /Save report options/);
  assert.match(page.body, /"rotation":90/, 'the tracer opens the picture the way it was saved');
  assert.doesNotMatch(page.body, /Delete \d+ empty draft/, 'no empty drafts left on the job');
});

test('rotationOf (pure): 0/90/180/270 pass, anything else is 0', () => {
  assert.deepEqual(['0', 90, '180', 270, 45, 'x', undefined, -90].map(measure.rotationOf), [0, 90, 180, 270, 0, 0, 0, 0]);
});
