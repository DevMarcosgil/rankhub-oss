// Photo packet (plan 2026-11-14 step 2): job photos pinned to estimate rooms, and the packet PDF.
// Pure part: the PDF renders a cover with the plan and one section per room. Database part: setAreaPhotos checks the photos belong to the
// job, the packet model numbers rooms in plan order with their photos, the route serves the PDF without money.view, deleting an area
// drops its links.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-packet-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument } from '@cantoo/pdf-lib';
import { dbAvailable, resetTables } from './helpers.js';
import { photoPacketPdf } from '../src/field/photo-packet-pdf.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const est = await import('../src/field/estimating.js');
const packet = await import('../src/field/estimate-packet.js');

function jpeg(color = '#c33') { const c = createCanvas(64, 48); const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, 64, 48); return c.toBuffer('image/jpeg'); }
const pagesOf = async (buf) => (await PDFDocument.load(buf)).getPageCount();
const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];

test('the packet PDF: a cover with the plan, then one page per room; 5 photos in a room run onto a second page', async () => {
  const photos = Array.from({ length: 5 }, (_, i) => ({ jpeg: jpeg(), stage: i ? 'damage' : 'before', taken_at: '2026-11-10 14:00:00', caption: `Ceiling stain ${i + 1}` }));
  const model = {
    title: 'Photo packet', estimate: { name: 'Water loss' }, job: { job_code: '26-318-0001', customer_name: 'Pat Example', address: '1 Test Rd, Richmond KY' },
    insurance: { carrier: 'Example Mutual', claim_number: 'CLM-1', date_of_loss: '2026-11-01' }, at: new Date(Date.UTC(2026, 10, 14)),
    plans: [{ name: 'Main floor', rooms: [{ number: 1, vertices: rect(0, 0, 12, 10) }, { number: 2, vertices: rect(12, 0, 8, 10) }] }],
    rooms: [
      { number: 1, name: 'Kitchen', plan_index: 0, vertices: rect(0, 0, 12, 10), floor_sf: 120, perimeter_ft: 44, height_ft: 8, doors: 1, windows: 2, openings: 0, photos },
      { number: 2, name: 'Hall', plan_index: 0, vertices: rect(12, 0, 8, 10), floor_sf: 80, perimeter_ft: 36, height_ft: 8, doors: 0, windows: 0, openings: 0, photos: [] },
      { number: 3, name: 'Closet (typed, not drawn)', plan_index: null, vertices: null, floor_sf: 12, perimeter_ft: 14, height_ft: 8, doors: 0, windows: 0, openings: 0, photos: [{ jpeg: Buffer.from('not a jpeg'), stage: 'other', taken_at: null, caption: '' }] },
    ],
  };
  const a = await photoPacketPdf(model);
  assert.equal(a.subarray(0, 5).toString(), '%PDF-');
  // cover 1 + Kitchen 2 (4 photos fit on the first page, the 5th runs on) + Hall 1 + Closet 1 = 5
  assert.equal(await pagesOf(a), 5);
  const b = await photoPacketPdf(model);
  assert.equal(crypto.createHash('sha256').update(a).digest('hex'), crypto.createHash('sha256').update(b).digest('hex'), 'same input, same bytes');
});

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

test('room photos: only this job\'s photos, packet order kept, PDF served, links go with the area', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'packet@example.com', password: 'longenough123', workspaceName: 'Packet' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'packet.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Pat Packet', address: '1 Test Rd, Richmond KY' });
  const other = await field.createJobTx(scope, { customer_name: 'Other Job', address: '2 Test Rd, Richmond KY' });
  const e = await est.createEstimate(scope, { job_id: job.id, name: 'Water loss', kind: 'structure' });
  let r = await est.readEstimate(scope, e.id);
  await est.saveSketch(scope, { id: e.id, revision: r.estimate.revision, kind: 'floor', data: { markups: [
    { id: 'k', type: 'area', vertices_pt: rect(0, 0, 12, 10), appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Kitchen', ceiling_ft: 8, openings: [{ seg: 0, kind: 'door', w_ft: 3, h_ft: 7, count: 1 }] } } },
    { id: 'h', type: 'area', vertices_pt: rect(12, 0, 8, 10), appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Hall', ceiling_ft: 8 } } },
  ], units: 'ftin', grid_ft: 0.5 } });
  r = await est.readEstimate(scope, e.id);
  const kitchen = r.areas.find((a) => a.name === 'Kitchen'); const hall = r.areas.find((a) => a.name === 'Hall');
  assert.ok(kitchen && hall);
  const photo = async (jobId, stage) => Number((await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, stage, thumb, caption, taken_at) VALUES (?,?,?,?,?,?,?,?,?)', [workspaceId, projectId, jobId, crypto.randomUUID(), 'photo', stage, jpeg(), `${stage} shot`, '2026-11-10 09:00:00'])).insertId);
  const p1 = await photo(job.id, 'before'); const p2 = await photo(job.id, 'damage'); const pX = await photo(other.id, 'damage');

  await assert.rejects(() => packet.setAreaPhotos(scope, { id: e.id, area_id: kitchen.id, photo_ids: [p1, pX] }), /not a photo of this job/);
  const saved = await packet.setAreaPhotos(scope, { id: e.id, area_id: kitchen.id, photo_ids: [p2, p1] });
  assert.deepEqual(saved.photo_ids, [p2, p1]);
  assert.deepEqual((await packet.areaPhotoMap(scope, e.id))[kitchen.id], [p2, p1], 'packet order is the order given');
  assert.equal((await packet.jobPhotos(scope, e.id)).length, 2, 'the picker lists this job\'s photos only');

  const m = await packet.packetModel(scope, e.id);
  assert.deepEqual(m.rooms.map((x) => [x.number, x.name, x.photos.length, x.doors]), [[1, 'Kitchen', 2, 1], [2, 'Hall', 0, 0]]);
  assert.equal(m.plans.length, 1); assert.equal(m.plans[0].rooms.length, 2);
  assert.equal(m.rooms[0].photos[0].stage, 'damage');

  const res = await app.inject({ method: 'GET', url: `/field/estimate/${e.id}/packet.pdf?project=${projectId}`, cookies: { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }) } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.rawPayload.subarray(0, 5).toString(), '%PDF-');
  assert.equal(await pagesOf(res.rawPayload), 3, 'cover, Kitchen, Hall');
  const anon = await app.inject({ method: 'GET', url: `/field/estimate/${e.id}/packet.pdf?project=${projectId}` });
  assert.ok([302, 401].includes(anon.statusCode), `signed out: ${anon.statusCode}`);
  assert.notEqual(anon.headers['content-type'], 'application/pdf');

  await packet.setAreaPhotos(scope, { id: e.id, area_id: kitchen.id, photo_ids: [] });
  assert.equal((await packet.areaPhotoMap(scope, e.id))[kitchen.id], undefined, 'an empty list clears the room');
  await packet.setAreaPhotos(scope, { id: e.id, area_id: hall.id, photo_ids: [p1] });
  r = await est.readEstimate(scope, e.id);
  await est.deleteArea(scope, { id: e.id, revision: r.estimate.revision, area_id: hall.id });
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_estimate_area_photos WHERE area_id=?', [hall.id]))[0].n, 0, 'deleting the area drops its links');
});
