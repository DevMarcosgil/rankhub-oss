// test/r13-photos.scan.test.js — round 13, track 6 (JN #44): document scan in the Camera.
//   1. public/camera-core.js (no DOM, evaluated in a vm like test/camera.queue.test.js): edge detection finds a bright
//      page on a dark background (also a tilted one), and the perspective warp flattens it to a clean page.
//   2. src/field/photos-detail.js scanToPdf: fixed input images give byte-identical PDFs (deterministic), one page each.
//   3. POST /field/camera action=scan-pdf (multipart, the way public/camera.js sends it) files one PDF on the job's
//      Documents tab; documents.edit needed; an assigned-only login cannot file on another job; bad pages are refused.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r13-scan-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const detail = await import('../src/field/photos-detail.js');
const { encodeJpeg } = await import('../src/field/exif-strip.js');

const src = fs.readFileSync(path.resolve(import.meta.dirname, '../public/camera-core.js'), 'utf8');
const sandbox = {}; sandbox.self = sandbox;
vm.runInNewContext(src, sandbox);
const C = sandbox.RankHubCameraCore;

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

// A w x h RGBA frame: dark table, a bright page inside the quadrilateral `quad` (point-in-polygon), a dark "text" bar.
function frame(w, h, quad) {
  const a = new Uint8Array(w * h * 4);
  const pts = [quad.tl, quad.tr, quad.br, quad.bl];
  const inside = (x, y) => { let c = false; for (let i = 0, j = 3; i < 4; j = i++) { const pi = pts[i]; const pj = pts[j]; if ((pi.y > y) !== (pj.y > y) && x < ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y) + pi.x) c = !c; } return c; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; const v = inside(x + 0.5, y + 0.5) ? 235 : 35; a[i] = a[i + 1] = a[i + 2] = v; a[i + 3] = 255; }
  return a;
}
const near = (p, q, tol) => Math.abs(p.x - q.x) <= tol && Math.abs(p.y - q.y) <= tol;

test('edge detection: an upright page and a tilted page; no page = null', () => {
  const up = { tl: { x: 30, y: 20 }, tr: { x: 130, y: 20 }, br: { x: 130, y: 140 }, bl: { x: 30, y: 140 } };
  const q1 = C.detectDocQuad(frame(160, 160, up), 160, 160);
  assert.ok(q1 && near(q1.tl, up.tl, 2) && near(q1.br, { x: 129, y: 139 }, 2), JSON.stringify(q1));
  const tilt = { tl: { x: 40, y: 18 }, tr: { x: 150, y: 35 }, br: { x: 132, y: 150 }, bl: { x: 22, y: 128 } };
  const q2 = C.detectDocQuad(frame(170, 170, tilt), 170, 170);
  for (const k of ['tl', 'tr', 'br', 'bl']) assert.ok(near(q2[k], tilt[k], 3), `${k}: ${JSON.stringify(q2[k])} vs ${JSON.stringify(tilt[k])}`);
  const blank = new Uint8Array(100 * 100 * 4).fill(120);
  assert.equal(C.detectDocQuad(blank, 100, 100), null, 'a flat frame has no page');
  assert.equal(C.detectDocQuad(null, 0, 0), null);
});

test('perspective warp flattens the tilted page: the output is (almost) all page, none of the table', () => {
  const tilt = { tl: { x: 40, y: 18 }, tr: { x: 150, y: 35 }, br: { x: 132, y: 150 }, bl: { x: 22, y: 128 } };
  const img = frame(170, 170, tilt);
  const q = C.detectDocQuad(img, 170, 170);
  const size = C.scanOutSize(q, 1700);
  assert.ok(size.width > 100 && size.height > 100, JSON.stringify(size));
  const out = C.warpQuad(img, 170, 170, q, size.width, size.height);
  let page = 0; for (let i = 0; i < out.length; i += 4) if (out[i] === 235) page++;
  assert.ok(page / (out.length / 4) > 0.97, `page share ${page / (out.length / 4)}`);
  const hm = C.homography([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 2, y: 2 }, { x: 0, y: 2 }]);
  assert.deepEqual(Array.from(hm).map(v => Math.round(v * 1000) / 1000), [2, 0, 0, 0, 2, 0, 0, 0, 1], 'a pure scale');
});

const page = (shade) => encodeJpeg({ width: 16, height: 20, rgb: Buffer.alloc(16 * 20 * 3, shade) }, 80);
test('scanToPdf: fixed images give the same bytes every time; one page per image; bad input refused', async () => {
  const pages = [page(250), page(200)];
  const at = new Date('2026-10-06T12:00:00Z');
  const a = await detail.scanToPdf(pages, { title: 'Permit card', at });
  const b = await detail.scanToPdf(pages, { title: 'Permit card', at });
  assert.equal(a.subarray(0, 5).toString(), '%PDF-');
  assert.ok(a.equals(b), 'deterministic: identical bytes for identical input');
  assert.equal(crypto.createHash('sha256').update(a).digest('hex'), crypto.createHash('sha256').update(b).digest('hex'));
  assert.equal((a.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 2, 'two pages');
  const c = await detail.scanToPdf([page(250)], { title: 'Permit card', at });
  assert.ok(!a.equals(c), 'different input, different bytes');
  await assert.rejects(detail.scanToPdf([], {}), /at least one page/);
  await assert.rejects(detail.scanToPdf([Buffer.from('not an image')], {}), /JPEG or PNG/);
  await assert.rejects(detail.scanToPdf(Array.from({ length: detail.SCAN_MAX_PAGES + 1 }, () => page(1)), {}), /at most 10 pages/);
});

// ---------- through the app ----------
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, accept: 'application/json' } };
}
const scanPost = (u, pid, fields, pages) => { const m = multipart({ project: String(pid), action: 'scan-pdf', ...fields }, pages.map((d, i) => ({ name: 'pages', filename: `page-${i + 1}.jpg`, type: 'image/jpeg', data: d }))); return u.b.request({ method: 'POST', url: '/field/camera?format=json', payload: m.payload, headers: m.headers }); };
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS scan' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'scan.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  return { scope, pid: p.insertId, b: browser(userId, workspaceId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return { userId: r.insertId, b: browser(r.insertId, t.scope.workspaceId) };
}

test('Camera: the Scan mode is offered; Save PDF files one PDF on the job Documents tab', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Ada Alder' });
  const cam = await t.b.get(`/field/camera?project=${t.pid}`);
  assert.ok(cam.body.includes('data-cam="mode" value="scan"') && cam.body.includes('data-cam="scan-finish"'));
  assert.ok(cam.body.includes('data-scan-file="1"'));
  const r = await scanPost(t, t.pid, { job_id: String(job.id), title: 'Permit card' }, [page(250), page(220)]);
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.result.pages, 2);
  assert.equal(body.result.name, 'Permit card.pdf');
  const doc = await one('SELECT * FROM field_documents WHERE id=?', [body.result.document_id]);
  assert.equal(Number(doc.job_id), Number(job.id)); assert.equal(doc.mime, 'application/pdf'); assert.equal(doc.name, 'Permit card.pdf');
});

test('scan permissions: documents.edit needed; an assigned-only login cannot file on another job; pages are checked', async () => {
  const t = await tenant();
  const mine = await field.createJobTx(t.scope, { customer_name: 'Bo Birch' });
  const other = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar' });
  const viewer = await member(t, 'crew@example.com', ['jobs.view']);
  assert.equal((await scanPost(viewer, t.pid, { job_id: String(mine.id) }, [page(250)])).statusCode, 403);
  assert.ok((await viewer.b.get(`/field/camera?project=${t.pid}`)).body.includes('data-scan-file="0"'));
  const lead = await member(t, 'lead@example.com', ['jobs.view', 'documents.edit', 'jobs.assigned_only']);
  await team.assign(t.scope, { job_id: mine.id, user_id: lead.userId });
  assert.equal((await scanPost(lead, t.pid, { job_id: String(other.id) }, [page(250)])).statusCode, 404, 'unassigned job');
  assert.equal((await scanPost(lead, t.pid, { job_id: String(mine.id) }, [page(250)])).statusCode, 200);
  const bad = await scanPost(t, t.pid, { job_id: String(mine.id) }, [Buffer.from('GIF89a not a jpeg')]);
  assert.equal(bad.statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_documents WHERE project_id=?', [t.pid])).n), 1);
});
