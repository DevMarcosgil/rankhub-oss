// test/field.estimate-packet.browser.test.js (photo packet, plan 2026-11-14 step 2) in a real headless Chrome over CDP.
// On the estimate page: Add photos on a room opens the job's photos, two are ticked and saved, the room shows 2, and the Download photo
// packet link serves a PDF. A copy of the PDF is written to RANKHUB_PACKET_OUT when that is set (to look at it).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-packet-ui-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas } from '@napi-rs/canvas';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const est = await import('../src/field/estimating.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const { config } = await import('../src/config.js');
const hasChrome = fs.existsSync(DEFAULT_CHROME);

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rect = (x, y, w, h) => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
function jpeg(color) { const c = createCanvas(320, 240); const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0, 0, 320, 240); g.fillStyle = '#fff'; g.font = '28px sans-serif'; g.fillText(color, 20, 130); return c.toBuffer('image/jpeg'); }

test('Add photos on a room, save, and download the photo packet', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}`, timeout: 150000 }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'packet-ui@example.com', password: 'longenough123', workspaceName: 'Packet UI' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'packet-ui.example']);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Pat Packet', address: '1 Test Rd, Richmond KY' });
  const e = await est.createEstimate(scope, { job_id: job.id, name: 'Water loss', kind: 'structure' });
  let r = await est.readEstimate(scope, e.id);
  await est.saveSketch(scope, { id: e.id, revision: r.estimate.revision, kind: 'floor', data: { markups: [
    { id: 'k', type: 'area', vertices_pt: rect(0, 0, 13.08, 9.83), appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Kitchen', ceiling_ft: 8.17, openings: [{ seg: 2, kind: 'door', w_ft: 2.92, h_ft: 6.58, count: 1 }, { seg: 1, kind: 'window', w_ft: 3.92, h_ft: 3.25, count: 1 }] } } },
    { id: 'h', type: 'area', vertices_pt: [[13.08, 0], [21.08, 0], [21.08, 14], [17, 14], [17, 9.83], [13.08, 9.83]], appearance: { closed: true, seg_tags: [null, null, null, null, null, null], attrs: { kind: 'room', name: 'Hall', ceiling_ft: 8 } } },
  ], units: 'ftin', grid_ft: 0.5 } });
  r = await est.readEstimate(scope, e.id);
  const kitchen = r.areas.find((a) => a.name === 'Kitchen');
  const ids = [];
  for (const [stage, color, cap] of [['before', '#3a6ea5', 'Kitchen before work'], ['damage', '#a5463a', 'Water stain over the sink'], ['damage', '#6a8f3a', 'Swollen base cabinet']]) {
    ids.push(Number((await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, stage, thumb, caption, taken_at) VALUES (?,?,?,?,?,?,?,?,?)', [workspaceId, projectId, job.id, crypto.randomUUID(), 'photo', stage, jpeg(color), cap, '2026-11-10 09:00:00'])).insertId));
  }

  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const appUrl = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width: 1200, height: 900, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
    await phone.open(`${base}/field/estimate?project=${projectId}&id=${e.id}&tab=estimate`, 1500);
    const add = await phone.evaluate(`(() => { const a = [...document.querySelectorAll('.est-photos a')].find((x) => x.href.includes('photos_area=${kitchen.id}')); if (!a) return null; return a.textContent.trim(); })()`);
    assert.equal(add, 'Add photos');
    await phone.open(`${base}/field/estimate?project=${projectId}&id=${e.id}&tab=estimate&photos_area=${kitchen.id}`, 1500);
    const cells = await phone.evaluate(`document.querySelectorAll('#area-photos-${kitchen.id} input[name=photo_ids]').length`);
    assert.equal(cells, 3, 'the three job photos are offered');
    const imgOk = await phone.evaluate(`Promise.all([...document.querySelectorAll('#area-photos-${kitchen.id} img')].map((i) => i.decode().then(() => i.naturalWidth > 0, () => false)))`);
    assert.deepEqual(imgOk, [true, true, true], 'thumbnails load');
    await phone.evaluate(`(() => { const f = document.getElementById('area-photos-${kitchen.id}'); for (const id of [${ids[1]}, ${ids[2]}]) f.querySelector('input[value="' + id + '"]').checked = true; f.querySelector('button[type=submit]').click(); return true; })()`);
    await sleep(1500);
    const links = await q('SELECT photo_id FROM field_estimate_area_photos WHERE area_id=? ORDER BY sort_order', [kitchen.id]);
    assert.equal(links.length, 2, 'two photos saved');
    const shown = await phone.evaluate(`(document.querySelector('.est-photos')?.textContent || '').replace(/\\s+/g, ' ')`);
    assert.match(shown, /Photos in the packet: 2/);
    const href = await phone.evaluate(`[...document.querySelectorAll('a')].find((a) => a.textContent.trim() === 'Download photo packet')?.getAttribute('href') || ''`);
    assert.match(href, new RegExp(`/field/estimate/${e.id}/packet\\.pdf`));
    const got = await phone.evaluate(`fetch(${JSON.stringify(href)}, { credentials: 'same-origin' }).then(async (res) => ({ status: res.status, type: res.headers.get('content-type'), b64: btoa(String.fromCharCode(...new Uint8Array(await res.arrayBuffer()))) }))`);
    assert.equal(got.status, 200); assert.equal(got.type, 'application/pdf');
    const pdf = Buffer.from(got.b64, 'base64');
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    if (process.env.RANKHUB_PACKET_OUT) fs.writeFileSync(process.env.RANKHUB_PACKET_OUT, pdf);
  } finally {
    config.appUrl = appUrl;
    await phone.close();
  }
});
