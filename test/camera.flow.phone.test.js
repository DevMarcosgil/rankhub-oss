// test/camera.flow.phone.test.js — fix-photos-camera (2026-10-06). Marcos, on an iPhone: (1) a job had no way to
// upload photos; (2) after taking a photo the Field camera's review screen showed a broken image (only the alt text
// "Photo just taken"). A real 390 x 844 headless Chrome with a fake camera, an iPhone Safari user agent, and the
// iPhone Safari failure modes emulated where Chrome differs (skipped without Chrome):
//   - blob: URLs that do not load into an <img> (the broken preview);
//   - IndexedDB that refuses Blobs, as Safari Private Browsing does ("Error preparing Blob/File data to be stored in
//     object store": the transaction aborts with a null error, which the camera used to print as "Could not save: null");
//   - canvas.toBlob() handing back null for a canvas over 16,777,216 px, iOS's canvas area cap.
// Each flow ends on the server: the photo is a field_photos row on the job, and it shows on the job's Photos tab.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-camera-flow-'));
const { dbAvailable, resetTables } = await import('./helpers.js');
// The browser posts from http://127.0.0.1:<port>; the CSRF origin check compares it with APP_URL (read when
// src/config.js first loads, which dbAvailable() triggers), so the port is fixed before anything imports the app.
const PORT = 21000 + Math.floor(Math.random() * 20000);
process.env.APP_URL = `http://127.0.0.1:${PORT}`;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const { launchPhone } = await import('../scripts/lib/cdp-phone.mjs');

// This fixture serves every app asset from its local HTTP server. The shared
// layout also links remote fonts and deferred scripts. A stalled CDN can
// otherwise prevent DOMContentLoaded, camera startup and queue delivery.
const localAssetsOnly = client => client.send('Network.setBlockedURLs', { urls: ['https://*'] });
let serverOffline = false;
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-camera-files-'));

let app; let phone; let base; let t;
before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  app = await buildApp({ logger: false });
  app.addHook('onRequest', async (request, reply) => {
    if (serverOffline) { reply.hijack(); request.raw.socket.destroy(); }
  });
  await app.listen({ port: PORT, host: '127.0.0.1' });
  base = `http://127.0.0.1:${PORT}`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'camflow@example.com', password: 'longenough123', workspaceName: 'Cam Flow' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'camflow.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Pat Moore', address: '5 Elm St' });
  t = { scope, projectId: p.insertId, jobId: job.id ?? job.job?.id, session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }) };
  phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 2, userAgent: IPHONE_UA, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  if (phone) {
    await localAssetsOnly(phone);
    await phone.send('Browser.grantPermissions', { origin: base, permissions: ['videoCapture'] }).catch(() => {});
    await phone.setCookies(base, { rh_session: t.session, rh_project: t.projectId });
  }
});
after(async () => { await phone?.close(); await app?.close(); await closePool(); });

const photosOnJob = () => q('SELECT id, job_id, mime, width, height, thumb IS NOT NULL AS has_thumb FROM field_photos WHERE project_id=? AND job_id=? AND deleted_at IS NULL ORDER BY id', [t.projectId, t.jobId]);
async function until(fn, ms = 15000) { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(200); } return v; }
// A page script that runs before the app's scripts on every load, removed after the test that added it.
async function withInit(source, fn, client = phone) {
  const { identifier } = await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
  try { return await fn(); } finally { await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }); }
}
const freshCamera = `try { indexedDB.deleteDatabase('rankhub-camera'); } catch (e) {}`;
const settings = (o) => Object.entries(o).map(([k, v]) => `try { localStorage.setItem('rh.camera.${k}', ${JSON.stringify(String(v))}); } catch (e) {}`).join('\n');
// Safari failure modes, emulated in Chrome.
const BROKEN_BLOB_URLS = `(() => { const real = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function (b) { real(b); return 'blob:' + location.origin + '/00000000-0000-4000-8000-000000000000'; }; })();`;
const IDB_REFUSES_BLOBS = `(() => { const put = IDBObjectStore.prototype.put;
  const hasBlob = (v, d) => d < 3 && v && typeof v === 'object' && (v instanceof Blob || Object.keys(v).some((k) => hasBlob(v[k], d + 1)));
  IDBObjectStore.prototype.put = function (v) { const r = put.apply(this, arguments); if (hasBlob(v, 0)) this.transaction.abort(); return r; }; })();`;
const IOS_CANVAS_CAP = `(() => { const tb = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (cb) { if (this.width * this.height > 16777216) { setTimeout(() => cb(null), 0); return; } return tb.apply(this, arguments); }; })();`;

async function openCamera() {
  await phone.open(`${base}/field/camera?project=${t.projectId}&job_id=${t.jobId}`, 300);
  const ready = await until(() => phone.evaluate(`!!document.querySelector('[data-cam="video"]').videoWidth`));
  assert.ok(ready, 'the fake camera streams into the viewfinder');
}
// A JPEG of w x h made by the browser itself (before any emulation is installed), saved for a file input.
async function jpegFile(name, w, h) {
  await phone.open(`${base}/login`, 100);
  const b64 = await phone.evaluate(`new Promise((res) => { const c = document.createElement('canvas'); c.width = ${w}; c.height = ${h};
    const x = c.getContext('2d'); x.fillStyle = '#3a6'; x.fillRect(0, 0, ${w}, ${h}); x.fillStyle = '#fff'; x.fillRect(${w} / 4, ${h} / 4, ${w} / 2, ${h} / 2);
    c.toBlob((b) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.readAsDataURL(b); }, 'image/jpeg', 0.8); })`);
  const file = path.join(tmp, name); fs.writeFileSync(file, Buffer.from(b64, 'base64')); return file;
}
async function setFiles(selector, files) {
  const doc = await phone.send('DOM.getDocument', { depth: 1 });
  const node = await phone.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
  assert.ok(node.nodeId, `${selector} is on the page`);
  await phone.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files });
}
const errorText = () => phone.evaluate(`(() => { const e = document.querySelector('[data-cam="error"]'); return e && !e.hidden && e.checkVisibility() ? e.textContent.trim() : ''; })()`);

test('iPhone: take a photo -> the review shows it although blob: URLs fail -> Keep -> it uploads although IndexedDB refuses Blobs -> it is on the job', async (c) => {
  if (!phone) return c.skip('Chrome not installed');
  await resetPhotos();
  await withInit([freshCamera, settings({ edit: true, quality: 'high', open: true }), BROKEN_BLOB_URLS, IDB_REFUSES_BLOBS].join('\n'), async () => {
    await openCamera();
    await phone.evaluate(`document.querySelector('[data-cam="shutter"]').click()`);
    assert.ok(await until(() => phone.evaluate(`!document.querySelector('[data-cam="review"]').hidden`)), 'the review opens after the shot');
    const shown = await until(() => phone.evaluate(`(() => { const im = document.querySelector('[data-cam="review-img"]'); const r = im.getBoundingClientRect();
      return im.complete && im.naturalWidth > 0 && r.width > 200 && r.height > 100 && im.checkVisibility() ? { w: im.naturalWidth, h: im.naturalHeight, box: [Math.round(r.width), Math.round(r.height)] } : null; })()`), 5000);
    assert.ok(shown, 'the photo just taken is visible on the review screen (not the alt text of a broken image)');
    await phone.evaluate(`document.querySelector('[data-cam="review-keep"]').click()`);
    const rows = await until(async () => { const r = await photosOnJob(); return r.length ? r : null; });
    assert.ok(rows && rows.length === 1, 'the photo reached the server');
    assert.equal(rows[0].mime, 'image/jpeg'); assert.equal(Number(rows[0].has_thumb), 1);
    const toast = await phone.evaluate(`document.querySelector('[data-cam="toast"]').textContent`);
    assert.doesNotMatch(String(toast) + (await errorText()), /null/, 'never "Could not save: null"');
  });
  // ... and the job's Photos tab shows it.
  await phone.open(`${base}/field/job?project=${t.projectId}&job=${t.jobId}&tab=photos`, 500);
  assert.ok(await until(() => phone.evaluate(`[...document.querySelectorAll('.ph-grid img')].some((i) => i.complete && i.naturalWidth > 0)`)), 'the photo shows on the job');
});

test('a browser whose IndexedDB refuses every write still uploads the photo from the page and says so in words', async (c) => {
  if (!phone) return c.skip('Chrome not installed');
  await resetPhotos();
  const refuseAll = `(() => { const put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function () { const r = put.apply(this, arguments); this.transaction.abort(); return r; }; })();`;
  await withInit([freshCamera, settings({ edit: false, quality: 'normal', open: true }), refuseAll].join('\n'), async () => {
    await openCamera();
    await phone.evaluate(`document.querySelector('[data-cam="shutter"]').click()`);
    const rows = await until(async () => { const r = await photosOnJob(); return r.length ? r : null; });
    assert.ok(rows && rows.length === 1, 'the photo reached the job without the offline queue');
    const toast = await phone.evaluate(`document.querySelector('[data-cam="toast"]').textContent`);
    assert.doesNotMatch(String(toast) + (await errorText()), /null/, 'never "Could not save: null"');
    // The row lands before the page has read the upload's response and dropped the item: wait for that, briefly.
    assert.ok(await until(() => phone.evaluate(`window.RankHubCamera.queueAll().then((a) => a.length === 0)`), 5000), 'nothing left waiting');
  });
});

test('iPhone: Ultra + Upload existing of a 20 MP photo is drawn under the iOS canvas cap and uploads', async (c) => {
  if (!phone) return c.skip('Chrome not installed');
  await resetPhotos();
  const big = await jpegFile('IMG_2000.jpg', 5000, 4000);
  await withInit([freshCamera, settings({ edit: false, quality: 'ultra', open: true }), IOS_CANVAS_CAP].join('\n'), async () => {
    await openCamera();
    await setFiles('[data-cam="file"]', [big]);
    const rows = await until(async () => { const r = await photosOnJob(); return r.length ? r : null; }, 20000);
    assert.ok(rows && rows.length === 1, `the 20 MP photo uploads (on screen: ${await errorText() || await phone.evaluate(`document.querySelector('[data-cam="toast"]').textContent`)})`);
  });
});

test('a capture that fails says so on screen and the message stays until dismissed', async (c) => {
  if (!phone) return c.skip('Chrome not installed');
  await resetPhotos();
  await withInit([freshCamera, settings({ edit: true, quality: 'high', open: true }), `HTMLCanvasElement.prototype.toBlob = function (cb) { setTimeout(() => cb(null), 0); };`].join('\n'), async () => {
    await openCamera();
    await phone.evaluate(`document.querySelector('[data-cam="shutter"]').click()`);
    const msg = await until(errorText, 5000);
    assert.match(msg, /photo/i, 'an on-screen error names what failed');
    assert.match(msg, /could not|failed/i);
    await sleep(3000); // longer than a toast lives
    assert.ok(await errorText(), 'still on screen');
    const review = await phone.evaluate(`(() => { const r = document.querySelector('[data-cam="review"]'); return { hidden: r.hidden, painted: r.checkVisibility() }; })()`);
    assert.deepEqual(review, { hidden: true, painted: false }, 'no review of a photo that does not exist, and the overlay is not painted over the controls');
    await phone.evaluate(`document.querySelector('[data-cam="error-dismiss"]').click()`);
    assert.equal(await errorText(), '', 'dismissed');
  });
});

test('job Photos tab at 390 px: Add photos takes several files from the photo library (a JPEG and an iPhone HEIC) and they land on the job', async (c) => {
  if (!phone) return c.skip('Chrome not installed');
  await resetPhotos();
  const jpg = await jpegFile('IMG_3001.jpg', 1200, 900);
  // An iPhone HEIC (ftyp heic). Chrome cannot decode it, so the page sends the original and the server keeps it.
  const heic = path.join(tmp, 'IMG_3002.HEIC');
  fs.writeFileSync(heic, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.from([0, 0, 0, 0]), Buffer.from('mif1heic'), Buffer.alloc(4000, 7)]));
  await phone.open(`${base}/field/job?project=${t.projectId}&job=${t.jobId}&tab=photos`, 500);
  const ctl = await phone.evaluate(`(() => { const i = document.querySelector('[data-photo-add] input[type=file]'); if (!i) return null; const l = i.closest('label') || i;
    const r = l.getBoundingClientRect(); return { accept: i.accept, multiple: i.multiple, visible: l.checkVisibility(), h: Math.round(r.height), right: Math.round(r.right), sw: document.documentElement.scrollWidth }; })()`);
  assert.ok(ctl, 'the job Photos tab has an Add photos control');
  assert.equal(ctl.accept, 'image/*'); assert.equal(ctl.multiple, true); assert.ok(ctl.visible, 'visible on a phone');
  assert.ok(ctl.h >= 44, `a 44 px tap target (got ${ctl.h})`); assert.ok(ctl.right <= 390 && ctl.sw <= 390, 'fits 390 px');
  await setFiles('[data-photo-add] input[type=file]', [jpg, heic]);
  const rows = await until(async () => { const r = await photosOnJob(); return r.length === 2 ? r : null; }, 20000);
  assert.ok(rows, `both files uploaded (status: ${await phone.evaluate(`(document.querySelector('[data-photo-add-status]') || {}).textContent`).catch(() => '?')})`);
  assert.deepEqual(rows.map((r) => r.mime).sort(), ['image/heic', 'image/jpeg']);
  assert.equal(Number(rows.find((r) => r.mime === 'image/jpeg').has_thumb), 1, 'the JPEG carries the phone-made thumb');
  // The tab reloads to show them.
  assert.ok(await until(() => phone.evaluate(`document.querySelectorAll('.ph-grid .ph-cell').length === 2`), 10000), 'both show on the job');
});

async function resetPhotos() { await q('DELETE FROM field_photos WHERE project_id=?', [t.projectId]); }

test('server render: Add photos is on a job\'s Photos tab (with a Camera link for that job), not in Trash, not on All photos', async () => {
  const cookie = `rh_session=${t.session}; rh_project=${t.projectId}`;
  const get = async (url) => { const r = await app.inject({ method: 'GET', url, headers: { cookie } }); assert.equal(r.statusCode, 200, url); return r.body; };
  const tab = await get(`/field/job?project=${t.projectId}&job=${t.jobId}&tab=photos`);
  assert.match(tab, new RegExp(`<form class="panel ph-add" data-photo-add data-project="${t.projectId}" data-job="${t.jobId}"`));
  assert.match(tab, /<input type="file" name="photos" multiple accept="image\/\*"/);
  assert.ok(tab.includes(`href="/field/camera?project=${t.projectId}&job_id=${t.jobId}"`), 'Open Camera files to this job');
  assert.match(tab, /<script src="\/static\/camera-core\.js\?v=[^"]+"><\/script>\s*<script src="\/static\/camera\.js\?v=[^"]+"><\/script>/);
  assert.doesNotMatch(await get(`/field/job?project=${t.projectId}&job=${t.jobId}&tab=photos&trash=1`), /data-photo-add/, 'not in Trash');
  assert.doesNotMatch(await get(`/field/photos?project=${t.projectId}`), /data-photo-add/, 'All photos has no single job to file to');
});

test('a locally dictated offline photo reconnects once and reaches the gallery and report', async (c) => {
  if (!phone) return c.skip('Chrome not installed');
  const speech = `const drawImage = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
    if (source instanceof HTMLVideoElement) window.capturedFrame = true;
    return drawImage.call(this, source, ...args);
  };
  window.SpeechRecognition = class {
    processLocally = false;
    static async available(options) {
      if (!options.processLocally || !options.langs.includes('en-US')) return 'unavailable';
      return window.offlinePackReady ? 'available' : 'downloadable';
    }
    static async install() { window.offlinePackReady = true; return true; }
    start() {
      if (!this.processLocally || !window.offlinePackReady) throw new Error('offline recognition requires local processing');
    }
    stop() {
      setTimeout(() => {
        this.onresult({ results: [[{ transcript: 'Flashing at the chimney' }]] });
        this.onend();
      }, 120);
    }
  }`;
  await resetPhotos();
  await withInit([settings({ edit: false, open: true, quality: 'normal' }), speech].join('\n'), async () => {
    await openCamera();
    await phone.evaluate("document.querySelector('[data-cam=settings-toggle]').click(); document.querySelector('[data-cam=offline-voice-install]').click()");
    assert.ok(await until(() => phone.evaluate("document.querySelector('[data-cam=offline-voice-status]').textContent.includes('ready')")));
    await phone.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    try {
      await phone.evaluate("document.querySelector('[data-cam=quick-caption]').click()");
      assert.equal(await phone.evaluate("document.querySelector('[data-cam=quick-caption]').getAttribute('aria-pressed')"), 'true');
      const frameAtShutter = await phone.evaluate("document.querySelector('[data-cam=shutter]').click(); Promise.resolve().then(() => Boolean(window.capturedFrame))");
      assert.equal(frameAtShutter, true, 'the frame is captured before delayed speech results arrive');
      assert.ok(await until(() => phone.evaluate('RankHubCamera.queueAll().then(rows => rows.length === 1)')));
      assert.equal((await photosOnJob()).length, 0);
    } finally {
      await phone.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    assert.ok(await until(() => phone.evaluate('RankHubCamera.queueAll().then(rows => !rows.length)')));
    await phone.evaluate('RankHubCamera.flush()');
    const rows = await q('SELECT id, caption, caption_source FROM field_photos WHERE project_id=? AND job_id=?', [t.projectId, t.jobId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].caption, 'Flashing at the chimney');
    assert.equal(rows[0].caption_source, 'voice');
    const { createShareLink } = await import('../src/field/share.js');
    const { createReport } = await import('../src/field/photo-reports.js');
    const selection = { job_id: t.jobId, photo_ids: [rows[0].id], title: 'Chimney flashing' };
    const gallery = await createShareLink(t.scope, { ...selection, kind: 'gallery' });
    const response = await app.inject({ url: '/g/' + gallery.token + '?format=json' });
    assert.equal(response.json().count, 1);
    const { setDriveMirror } = await import('../src/field/drive-gate.js');
    const { mirrorPhotoReport } = await import('../src/jobs/field_photo_report_mirror.js');
    await q('UPDATE field_jobs SET drive_folder_id=? WHERE id=?', ['job-folder', t.jobId]);
    await setDriveMirror(t.scope, true);
    const report = await createReport(t.scope, { ...selection, status: 'final' });
    const pdf = await app.inject({ url: '/r/' + report.public_token + '/report.pdf' });
    assert.equal(pdf.statusCode, 200);
    const { PDFDocument, PDFRawStream, PDFName } = await import('@cantoo/pdf-lib');
    const parsed = await PDFDocument.load(pdf.rawPayload);
    const images = parsed.context.enumerateIndirectObjects().filter(([, obj]) =>
      obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype'))?.toString() === '/Image');
    assert.equal(images.length, 1, 'the captured image is embedded exactly once');
    const job = { workspace_id: t.scope.workspaceId, payload: { reportId: report.id, projectId: t.projectId, revision: report.revision } };
    let uploads = 0;
    const drive = {
      tokenFor: async () => 'fixture-token',
      http: async (url, options = {}) => {
        const api = new URL(url);
        if (api.pathname.endsWith('/generateIds')) return Response.json({ ids: ['fixture-pdf'] });
        if (api.searchParams.has('q')) {
          assert.match(api.searchParams.get('q'), /'job-folder' in parents/);
          return Response.json({ files: [{ id: 'reports-folder' }] });
        }
        assert.equal(options.method, 'POST');
        assert.ok(options.body.includes(Buffer.from('"parents":["reports-folder"]')));
        assert.ok(options.body.includes(images[0][1].getContents()), 'Drive receives the same embedded photo');
        uploads++;
        return Response.json({ id: 'fixture-pdf' });
      }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await mirrorPhotoReport(job, drive)).result.drive_file_id, 'fixture-pdf');
    }
    assert.equal(uploads, 1, 'replaying the report job does not upload another copy');
  });
});


test('manual camera stays closed until tapped and resumes the live view when the crew returns', async c => {
  if (!phone) return c.skip('Chrome not installed');
  await withInit(settings({ open: false }), async () => {
    await phone.open(base + '/field/camera?project=' + t.projectId);
    const visibility = hidden => phone.evaluate(`Object.defineProperty(document, 'hidden', { configurable: true, value: ${hidden} }); document.dispatchEvent(new Event('visibilitychange'))`);
    const live = () => phone.evaluate("document.querySelector('[data-cam=video]').srcObject?.getVideoTracks()[0]?.readyState === 'live'");
    await visibility(true);
    await visibility(false);
    await sleep(400);
    assert.equal(await live(), false, 'an unopened camera stays closed across app switches');
    await phone.evaluate("document.querySelector('[data-cam=start]').click()");
    assert.ok(await until(live));
    await visibility(true);
    assert.equal(await live(), false);
    await visibility(false);
    assert.ok(await until(live, 4000), 'a manually opened camera resumes');
  });
});

test('reopening a job camera during an outage preserves the requested job and the pending photo across a reload', async c => {
  if (!phone) return c.skip('Chrome not installed');
  await resetPhotos();
  const other = await field.createJobTx(t.scope, { customer_name: 'Second camera job' });
  const url = job => base + '/field/camera?project=' + t.projectId + '&job_id=' + job;
  await withInit(settings({ open: true, edit: false }), async () => {
    await openCamera();
    assert.ok(await until(() => phone.evaluate('!!navigator.serviceWorker.controller')));
    await phone.open(url(t.jobId));
    await phone.open(url(other.id));
    try {
      serverOffline = true;
      await phone.open(url(t.jobId) + '&walkthrough=1#walkthrough-notes');
      assert.equal(await phone.evaluate("document.querySelector('[data-cam=job]')?.value"), String(t.jobId), 'the cached shell opens the job in the requested link');
      assert.ok(await until(() => phone.evaluate("document.querySelector('[data-cam=video]')?.videoWidth > 0")));
      await phone.evaluate("document.querySelector('[data-cam=shutter]').click()");
      assert.ok(await until(() => phone.evaluate('RankHubCamera.queueAll().then(rows => rows.length === 1)')));
      await phone.open(url(t.jobId));
      assert.equal(await phone.evaluate('RankHubCamera.queueAll().then(rows => rows[0]?.meta.job_id)'), String(t.jobId));
      await phone.open(base + '/field/camera?project=' + (t.projectId + 10000));
      assert.equal(await phone.evaluate('!!document.querySelector("[data-cam-root]")'), false, 'a different project cannot open this cached camera');
    } finally { serverOffline = false; }
    await phone.open(url(t.jobId));
    assert.ok(await until(async () => (await photosOnJob()).length === 1));
    await phone.evaluate('RankHubCamera.flush()');
    const rows = await q('SELECT job_id FROM field_photos WHERE project_id=?', [t.projectId]);
    assert.deepEqual(rows.map(row => Number(row.job_id)), [Number(t.jobId)]);
  });
});


test('the Field worker delivers an offline photo after the camera page closes', async c => {
  if (!phone) return c.skip('Chrome not installed');
  await resetPhotos();
  await openCamera();
  assert.ok(await until(() => phone.evaluate('!!navigator.serviceWorker.controller')));
  const registrations = phone.waitForEvent('ServiceWorker.workerRegistrationUpdated');
  await phone.send('ServiceWorker.enable');
  const registration = (await registrations)?.registrations.find(r => r.scopeURL === base + '/field/' && !r.isDeleted);
  assert.ok(registration, 'the Field worker is registered');
  try {
    serverOffline = true;
    await phone.evaluate("document.querySelector('[data-cam=shutter]').click()");
    assert.ok(await until(() => phone.evaluate('RankHubCamera.queueAll().then(rows => rows.length === 1)')));
    await phone.open('about:blank');
  } finally { serverOffline = false; }
  try {
    const event = { origin: base, registrationId: registration.registrationId, tag: 'rh-camera-flush', lastChance: false };
    await phone.send('ServiceWorker.dispatchSyncEvent', event);
    assert.ok(await until(async () => (await photosOnJob()).length === 1));
    await phone.send('ServiceWorker.dispatchSyncEvent', event);
    await phone.open(base + '/field/camera?project=' + t.projectId);
    assert.equal(await phone.evaluate('RankHubCamera.queueAll().then(rows => rows.length)'), 0);
    assert.equal((await photosOnJob()).length, 1);
    await phone.send('Network.clearBrowserCookies');
    await phone.open(base + '/login');
    const clean = await until(() => phone.evaluate(`(async () => {
      const keys = (await caches.keys()).filter(key => key.startsWith('rh-field-shell'));
      const pages = (await Promise.all(keys.map(async key => (await (await caches.open(key)).keys())))).flat();
      return pages.length > 0 && !pages.some(request => new URL(request.url).pathname === '/field/camera');
    })()`));
    assert.ok(clean, 'sign-in clears every saved camera link and retains the shared assets');
  } finally { await phone.send('ServiceWorker.disable'); }
});

test('iPhone bridge retains the selected job and caption and sends the native queue when the job board opens', async c => {
  if (!phone) return c.skip('Chrome not installed');
  // The app and Safari have independent cookie and worker stores on the device.
  const nativePhone = await launchPhone({ userAgent: IPHONE_UA + ' RankHubApp/0.1.0' });
  await localAssetsOnly(nativePhone);
  await nativePhone.setCookies(base, { rh_session: t.session, rh_project: t.projectId });
  const plugins = `window.fixtureErrors = [];
  window.addEventListener('error', event => window.fixtureErrors.push(event.message || 'Resource failed'));
  window.addEventListener('unhandledrejection', event => window.fixtureErrors.push(String(event.reason)));
  window.Capacitor = { isNativePlatform: () => true, Plugins: {
    // The app calls the pinned Swift plugin directly, without the JS wrapper.
    SecureStorage: {
      internalGetItem: async ({ prefixedKey, sync }) => ({
        data: prefixedKey === 'rh_device_token' && sync === false ? 'device-fixture' : null
      })
    },
    Camera: { getPhoto: async () => ({ base64String: 'fixture-image', format: 'jpeg' }) },
    Network: { getStatus: async () => ({ connected: true }) },
    Filesystem: {
      readFile: async ({ path }) => {
        const data = localStorage.getItem('fixture-file:' + path);
        if (data === null) throw Object.assign(new Error('missing'), { code: 'OS-PLUG-FILE-0008' });
        return { data };
      },
      writeFile: async ({ path, data }) => { localStorage.setItem('fixture-file:' + path, data); return { uri: path }; },
      deleteFile: async ({ path }) => localStorage.removeItem('fixture-file:' + path)
    },
    FileTransfer: { uploadFile: async ({ params, headers }) => {
      if (headers?.Authorization !== 'Bearer device-fixture') throw new Error('missing fixture authorization');
      if (location.pathname !== '/field/board') throw new Error('offline');
      const sent = JSON.parse(localStorage.getItem('fixture-deliveries') || '[]');
      sent.push(params); localStorage.setItem('fixture-deliveries', JSON.stringify(sent));
      return { responseCode: '201' };
    } }
  } };`;
  try {
    await withInit(plugins, async () => {
      await nativePhone.open(base + '/field/camera?project=' + t.projectId + '&job_id=' + t.jobId);
      const visible = await until(() => nativePhone.evaluate("document.querySelector('[data-native-capture]')?.hidden === false"), 5000);
      assert.ok(visible, JSON.stringify(await nativePhone.evaluate(`({ path: location.pathname, native: document.body.dataset.native,
        button: !!document.querySelector('[data-native-capture]'), bridge: !!document.querySelector('script[src*="native-bridge"]'),
        errors: window.fixtureErrors })`)));
      await nativePhone.evaluate(`document.querySelector('[data-cam=stage][value=damage]').click();
        const caption = document.querySelector('[data-cam=caption]');
        caption.value = 'Visible tear'; caption.dispatchEvent(new Event('input'));
        document.querySelector('[data-native-capture]').click();`);
      assert.ok(await until(() => nativePhone.evaluate("document.querySelector('[data-native-queue]').textContent.includes('1 waiting')")));
      await nativePhone.open(base + '/field/board?project=' + t.projectId);
      const sent = await until(() => nativePhone.evaluate("JSON.parse(localStorage.getItem('fixture-deliveries'))"));
      assert.ok(sent, 'the native queue authenticated and delivered on the board');
      assert.equal(sent.length, 1);
      assert.equal(sent[0].job_id, String(t.jobId));
      assert.equal(sent[0].stage, 'damage');
      assert.equal(sent[0].caption, 'Visible tear');
      assert.equal(sent[0].caption_source, 'typed');
      assert.ok(await until(() => nativePhone.evaluate("localStorage.getItem('fixture-file:photo-queue.json') === '[]'")));
    }, nativePhone);
  } finally { await nativePhone.close(); }
});
