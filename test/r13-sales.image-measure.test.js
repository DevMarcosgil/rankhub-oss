// test/r13-sales.image-measure.test.js — r13 Roofr #22 P3 (2026-10-06): measure on your own uploaded plan or aerial with a
// two-point scale calibration. The calibration math is checked against a known 10 m reference; traced pixel corners
// become feet on a local plane and the usual geometry gives the totals; every page, CSV and PDF says "self-measured,
// scaled image" and never credits KyFromAbove; LiDAR and the map save are refused. Synthetic images only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-img-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const measure = await import('../src/field/measure.js');
const { planAreaSqft, slopeFactor } = await import('../src/field/geometry.js');
const { usesImagery } = await import('../src/field/proposals.js');
const zlib = await import('node:zlib');
const { PDFDocument, PDFArray, PDFName } = await import('@cantoo/pdf-lib');
async function pdfText(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map(page => { const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map(ref => { const st = d.context.lookup(ref); const raw = Buffer.from(st.contents); return (String(st.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join(' '); }).join(' ');
}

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
// A PNG header of the given size (the measure stores the bytes and reads the size; it never decodes the pixels).
function png(w, h) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR'), ihdr, Buffer.alloc(4), Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.alloc(4)]);
}
function multipart(fields, files) {
  const boundary = `----r13img${Date.now().toString(16)}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

test('calibration (pure): two points 200 px apart that are 10 m apart -> 32.808399 ft / 200 px; a 400 x 300 px rectangle is 65.6168 x 49.2126 ft', () => {
  const c = measure.calibrate([100, 100], [300, 100], '10', 'm');
  assert.equal(c.ref_px, 200); assert.equal(c.ref_ft, 32.808399);
  assert.ok(Math.abs(c.ft_per_px - 10 / 0.3048 / 200) < 1e-12);
  const feet = measure.calibrate([0, 0], [120, 160], 50, 'ft'); // 3-4-5: 200 px
  assert.equal(feet.ft_per_px, 0.25);
  const ring = [[0, 0], [400, 0], [400, 300], [0, 300]].map(p => measure.pxToLngLat(measure.IMAGE_ORIGIN, c.ft_per_px, p));
  const expected = (400 * c.ft_per_px) * (300 * c.ft_per_px);
  assert.ok(Math.abs(expected - 3229.17) < 0.01, `${expected}`);
  assert.ok(Math.abs(planAreaSqft(ring) - expected) < 0.5, `plan area ${planAreaSqft(ring)} vs ${expected}`);
  assert.throws(() => measure.calibrate([0, 0], [5, 0], 10, 'ft'), /at least 10 pixels/);
  assert.throws(() => measure.calibrate([0, 0], [100, 0], 0, 'ft'), /real distance/);
  assert.throws(() => measure.calibrate([0, 0], [100, 0], 10, 'yd'), /ft or m/);
  assert.deepEqual(measure.imageInfo(png(800, 600)), { mime: 'image/png', width: 800, height: 600 });
  assert.throws(() => measure.imageInfo(Buffer.from('%PDF-1.7 not an image at all....')), /JPEG or PNG/);
});

test('upload own image -> calibrate -> trace -> server totals; marked self-measured on page, CSV and PDF; no KyFromAbove credit; LiDAR and map save refused', async () => {
  const a = await tenant('img-owner@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Ana Ruiz', address: '3 Plan St, Richmond KY' });
  const bad = multipart({ action: 'image-upload', project: String(a.projectId), job_id: String(job.id) }, [{ name: 'image', filename: 'plan.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 a pdf, not an image..........') }]);
  const refused = await a.act('measure', bad.payload, bad.headers);
  assert.equal(refused.statusCode, 400); assert.match(refused.json().error, /JPEG or PNG/);
  const up = multipart({ action: 'image-upload', project: String(a.projectId), job_id: String(job.id) }, [{ name: 'image', filename: 'site-plan.png', type: 'image/png', data: png(800, 600) }]);
  const made = await a.must('measure', up.payload, up.headers);
  assert.deepEqual(made.image, { width: 800, height: 600 });
  const img = await a.b.get(`/field/measure/${made.id}/image?project=${a.projectId}`);
  assert.equal(img.statusCode, 200); assert.equal(img.headers['content-type'], 'image/png'); assert.ok(img.rawPayload.equals(png(800, 600)));
  assert.equal((await createBrowser(app).get(`/field/measure/${made.id}/image?project=${a.projectId}`)).statusCode, 302, 'login required');

  const facets = [{ id: 'a', ring_px: [[0, 0], [400, 0], [400, 300], [0, 300]], pitch: 6 }, { id: 'g', ring_px: [[500, 0], [600, 0], [600, 100], [500, 100]], pitch: 0, structure: 'Shed' }];
  const saved = await a.must('measure', { action: 'image-save', job_id: job.id, measure_id: made.id, revision: 1, p1: [100, 100], p2: [300, 100], ref_len: '10', ref_unit: 'm', facets: JSON.stringify(facets), edges: '[]' });
  const k = 10 / 0.3048 / 200;
  const expected = 400 * k * 300 * k * slopeFactor(6) + 100 * k * 100 * k;
  assert.ok(Math.abs(saved.totals.area_sqft - expected) < 1, `area ${saved.totals.area_sqft} vs ${expected}`);
  assert.equal(saved.image_scale.ref_unit, 'm'); assert.equal(saved.image_scale.facets_px.length, 2);
  assert.equal(saved.imagery_id, null);
  await assert.rejects(measure.saveImageMeasure(a.scope, { id: made.id, revision: 1, p1: [0, 0], p2: [200, 0], ref_len: 10, facets: [] }), { statusCode: 409 }, 'stale revision');

  const page = await a.b.get(`/field/measure?project=${a.projectId}&job=${job.id}&measure=${made.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Self-measured, scaled image: traced by hand on your uploaded image with a scale of 10 m over 200 px/);
  assert.match(page.body, /field-measure-image\.js/); assert.doesNotMatch(page.body, /maplibre-gl\.css/, 'no map for an image measure');
  assert.match(page.body, /<td>Shed<\/td>/, 'per-structure subtotals here too');
  const csv = await measure.measureCsv(a.scope, made.id);
  assert.match(csv, /Self-measured, scaled image/);
  const pdf = (await pdfText(fs.readFileSync((await measure.writeMeasurePdf(a.scope, made.id)).abs))).toUpperCase();
  const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
  assert.ok(pdf.includes(hex('Self-measured, scaled image')), 'the report says self-measured');
  assert.ok(!pdf.includes(hex('Imagery: KyFromAbove')), 'and never credits KyFromAbove');
  assert.equal(usesImagery(made.id, 'draw', 1), false); assert.equal(usesImagery(made.id, 'draw', 0), true);

  await assert.rejects(measure.requestPitch(a.scope, { id: made.id }), { statusCode: 409 });
  await assert.rejects(measure.saveMeasure(a.scope, { id: made.id, revision: saved.revision, facets: [], edges: [] }), { statusCode: 400 });
  const b = await tenant('img-other@example.com');
  assert.equal((await b.b.get(`/field/measure/${made.id}/image?project=${b.projectId}`)).statusCode, 404);
  await assert.rejects(measure.saveImageMeasure(b.scope, { id: made.id, revision: saved.revision, p1: [0, 0], p2: [200, 0], ref_len: 10, facets: [] }), { statusCode: 404 });
});

test('review fix (r13 #133): a structure name carrying </script> stays inside the img-data JSON block and round-trips intact', async () => {
  const a = await tenant('xss@img.example');
  const job = await a.must('board', { action: 'create', customer_name: 'Ana Ruiz', address: '3 Plan St, Richmond KY' });
  const up = multipart({ action: 'image-upload', project: String(a.projectId), job_id: String(job.id) }, [{ name: 'image', filename: 'p.png', type: 'image/png', data: png(800, 600) }]);
  const made = await a.must('measure', up.payload, up.headers);
  const evil = '</script><img src=x onerror=alert(1)>';
  const facets = [{ id: 'a', ring_px: [[0, 0], [400, 0], [400, 300], [0, 300]], pitch: 6, structure: evil }];
  await a.must('measure', { action: 'image-save', job_id: job.id, measure_id: made.id, revision: 1, p1: [100, 100], p2: [300, 100], ref_len: '10', ref_unit: 'ft', facets: JSON.stringify(facets), edges: '[]' });
  const page = await a.b.get(`/field/measure?project=${a.projectId}&job=${job.id}&measure=${made.id}`);
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes('<img src=x'), 'the structure name must not reach the page as raw HTML');
  const start = page.body.indexOf('<script type="application/json" id="img-data">');
  assert.ok(start > 0, 'img-data block present');
  const bodyStart = start + '<script type="application/json" id="img-data">'.length;
  const raw = page.body.slice(bodyStart, page.body.indexOf('</script>', bodyStart));
  assert.ok(!raw.includes('<'), 'no literal < inside the JSON block');
  const data = JSON.parse(raw);
  assert.equal(data.facets_px.find(f => f.id === 'a').structure, evil.slice(0, 40), 'the name round-trips through the escape');
});

test('review follow-up (r13 #133): purging a job never deletes another job\'s measure image that shares the bytes; the last purge removes the file', async () => {
  const a = await tenant('purge@img.example');
  const files = await import('../src/field/files.js');
  const jobA = await a.must('board', { action: 'create', customer_name: 'Ana Ruiz', address: '3 Plan St, Richmond KY' });
  const jobB = await a.must('board', { action: 'create', customer_name: 'Ben Ortiz', address: '4 Plan St, Richmond KY' });
  const upload = async job => { const up = multipart({ action: 'image-upload', project: String(a.projectId), job_id: String(job.id) }, [{ name: 'image', filename: 'p.png', type: 'image/png', data: png(800, 600) }]); return a.must('measure', up.payload, up.headers); };
  const mA = await upload(jobA); const mB = await upload(jobB);
  const keyOf = async id => (await q("SELECT JSON_UNQUOTE(JSON_EXTRACT(image_scale, '$.storage_key')) AS k FROM field_measures WHERE id=?", [id]))[0].k;
  const key = await keyOf(mB.id);
  assert.ok(key, 'measure image has a storage key'); assert.equal(await keyOf(mA.id), key, 'same bytes, same content-addressed file');
  // Job A also holds a document with the same bytes (the case the purge's file sweep looks at).
  await q("INSERT INTO field_documents (workspace_id, project_id, job_id, name, mime, size_bytes, sha256, storage_key) VALUES (?,?,?,?,?,?,?,?)", [a.workspaceId, a.projectId, jobA.id, 'p.png', 'image/png', 1, 'a'.repeat(64), key]);
  await a.must('job', { action: 'trash', job_id: jobA.id });
  await a.must('trash', { action: 'purge', job_id: jobA.id });
  assert.ok(fs.existsSync(files.localPath(key)), 'job B still names the file, so it stays on disk');
  assert.equal((await a.b.get(`/field/measure/${mB.id}/image?project=${a.projectId}`)).statusCode, 200, 'job B\'s measure image still loads');
  await a.must('job', { action: 'trash', job_id: jobB.id });
  await a.must('trash', { action: 'purge', job_id: jobB.id });
  assert.ok(!fs.existsSync(files.localPath(key)), 'no row names the file after the last purge, so it is removed');
});
