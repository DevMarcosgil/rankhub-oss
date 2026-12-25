// test/field.plan.raster.job.test.js - plan raster: renderPage (pdfjs + @napi-rs/canvas) and the field/plan-raster job.
// The static imports in src/field/plan-raster.js throw at load when @napi-rs/canvas or pdfjs-dist cannot load, so a missing binary FAILS this file (never skips).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-plan-raster-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadImage, createCanvas } from '@napi-rs/canvas';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool, withAdvisoryLock } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const P = await import('../src/field/plan.js');
const documents = await import('../src/field/documents.js');
const files = await import('../src/field/files.js');
const R = await import('../src/field/plan-raster.js');
const { renderPage } = R;
const { runPlanRaster, raster } = await import('../src/jobs/plan-raster.js');
const { rasterSize } = await import('../public/field-plan-coords.js');

const TWO = fs.readFileSync(new URL('./fixtures/plan/two-pages.pdf', import.meta.url));
const ROT = fs.readFileSync(new URL('./fixtures/plan/rotated.pdf', import.meta.url));

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const job = await field.createJobTx(scope, { customer_name: 'Raster Job' });
  return { workspaceId, userId, projectId: p.insertId, scope, job };
}
async function open(t, buffer) {
  const r = await documents.uploadDocument(t.scope, { job_id: t.job.id, file: { upload: true, filename: 'plans.pdf', mimetype: 'application/pdf', buffer } });
  const document_id = r.ids[0];
  const o = await P.openPlan(t.scope, { job_id: t.job.id, document_id });
  return { document_id, measure_id: o.measure_id };
}
const jobFor = (t, measure_id) => ({ id: 1, type: 'field/plan-raster', payload: { measure_id, workspace_id: t.workspaceId, project_id: t.projectId, key: `plan-raster:${measure_id}` } });
const pagesOf = measure_id => q('SELECT * FROM field_plan_pages WHERE measure_id=? ORDER BY page_no', [measure_id]);
const isJpeg = b => Buffer.isBuffer(b) && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `expected ${b} +/- ${tol}, got ${a}`);

test('renderPage fixture A page 0: JPEG, longest edge <= 4000, px_per_pt = 4000/2592, 320 px thumbnail', async () => {
  const r = await renderPage(TWO, 0);
  assert.ok(isJpeg(r.jpeg)); assert.ok(isJpeg(r.thumb));
  assert.ok(Math.max(r.width, r.height) <= 4000);
  near(r.px_per_pt, 4000 / 2592, 1e-6);
  assert.deepEqual([r.width, r.height], [4000, 2667]);
  const th = await loadImage(r.thumb);
  assert.equal(th.width, 320); assert.equal(th.height, Math.round(2667 * 320 / 4000));
  const big = await loadImage(r.jpeg);
  assert.deepEqual([big.width, big.height], [r.width, r.height]);
});

// Fixture A sheet 1 (scripts/make-plan-fixtures.mjs) is 2592x1728 pt with a 1 pt gray (0.3) diagonal from (72,72) to (2520,1656) pt.
// darkAlongDiagonal samples 60 points on that line in the rendered JPEG (y flipped, px_per_pt scale) and counts the ones whose darkest
// pixel in a 5x5 window is below 128 luminance. A blank (all-white) render scores 0.
async function darkAlongDiagonal(jpeg, pxPerPt, H = 1728) {
  const img = await loadImage(jpeg);
  const c = createCanvas(img.width, img.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, img.width, img.height).data;
  const lum = (x, y) => { const i = (y * img.width + x) * 4; return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]; };
  let dark = 0;
  const N = 60;
  for (let k = 1; k < N; k++) {
    const X = 72 + (2520 - 72) * k / N, Y = 72 + (1656 - 72) * k / N;
    const cx = Math.round(X * pxPerPt), cy = Math.round((H - Y) * pxPerPt);
    let min = 255;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x >= 0 && y >= 0 && x < img.width && y < img.height) min = Math.min(min, lum(x, y));
    }
    if (min < 128) dark++;
  }
  return dark;
}

test('renderPage fixture A draws the sheet: the diagonal is dark in the JPEG (and a blank JPEG fails the same check)', async () => {
  const r = await renderPage(TWO, 0);
  const dark = await darkAlongDiagonal(r.jpeg, r.px_per_pt);
  assert.ok(dark >= 50, `dark samples on the diagonal: ${dark} of 59`);
  // RED proof: the same check on an all-white JPEG of the same size scores 0, so a blank render cannot pass.
  const blank = createCanvas(r.width, r.height);
  const bctx = blank.getContext('2d');
  bctx.fillStyle = '#fff'; bctx.fillRect(0, 0, r.width, r.height);
  assert.equal(await darkAlongDiagonal(await blank.encode('jpeg', 85), r.px_per_pt), 0);
});

test('renderPage fixture B (CropBox, /Rotate 90): rotated sheet is landscape (crop 1600x2400 swapped by /Rotate 90) and matches rasterSize within 1 px', async () => {
  const r = await renderPage(ROT, 0);
  assert.ok(isJpeg(r.jpeg));
  assert.ok(r.width > r.height, `swapped: ${r.width}x${r.height}`); // unrotated crop is portrait 1600x2400
  assert.ok(Math.max(r.width, r.height) <= 4000);
  const want = rasterSize({ crop_box: [100, 100, 1700, 2500], rotation: 90 }, r.px_per_pt);
  assert.ok(Math.abs(r.width - want.w) <= 1 && Math.abs(r.height - want.h) <= 1, `${r.width}x${r.height} vs ${want.w}x${want.h}`);
  near(r.px_per_pt, 4000 / 2400, 1e-6);
  if (process.env.PLAN_RASTER_DUMP) fs.writeFileSync(process.env.PLAN_RASTER_DUMP, r.jpeg);
});

test('renderPage honours maxEdgePx and rejects a bad page index with a plain Error', async () => {
  const r = await renderPage(TWO, 1, { maxEdgePx: 1000 });
  assert.ok(Math.max(r.width, r.height) <= 1000);
  await assert.rejects(renderPage(TWO, 7), e => e instanceof Error && /page/i.test(e.message));
});

test('job: a spent budget gives one page per run; run 1 -> done:false and page 1 ready, run 2 -> done:true and both ready', async () => {
  const t = await tenant('r1@example.com');
  const { measure_id } = await open(t, TWO);
  const a = await runPlanRaster(jobFor(t, measure_id), { budgetMs: 0 });
  assert.equal(a.done, false); assert.ok(a.next instanceof Date);
  let pages = await pagesOf(measure_id);
  assert.deepEqual(pages.map(p => p.status), ['ready', 'queued']);
  assert.ok(pages[0].raster_key && pages[0].thumb_key);
  assert.ok(await files.hasLocal(pages[0].raster_key)); assert.ok(await files.hasLocal(pages[0].thumb_key));
  assert.ok(isJpeg(await files.readLocal(pages[0].raster_key)));
  near(Number(pages[0].raster_px_per_pt), 4000 / 2592, 1e-6);
  const b = await runPlanRaster(jobFor(t, measure_id), { budgetMs: 0 });
  assert.equal(b.done, true); assert.deepEqual(b.result, { ready: 2, failed: 0 });
  pages = await pagesOf(measure_id);
  assert.deepEqual(pages.map(p => p.status), ['ready', 'ready']);
  const c = await runPlanRaster(jobFor(t, measure_id)); // nothing left: idempotent
  assert.equal(c.done, true); assert.deepEqual(c.result, { ready: 2, failed: 0 });
});

test('job: the default 45 second budget draws every sheet in one run (the old one-sheet-a-minute crawl is gone)', async () => {
  const t = await tenant('r1b@example.com');
  const { measure_id } = await open(t, TWO);
  const a = await runPlanRaster(jobFor(t, measure_id));
  assert.equal(a.done, true); assert.deepEqual(a.result, { ready: 2, failed: 0 });
  assert.deepEqual((await pagesOf(measure_id)).map(p => p.status), ['ready', 'ready']);
});

test('job: an injected clock sets where the budget ends; at least one page is drawn per run', async () => {
  const t = await tenant('r1c@example.com');
  const { measure_id } = await open(t, TWO);
  let ticks = 0;
  const now = () => ticks++ * 50000; // each look at the clock is 50 s later: the 45 s budget is spent after the first page
  const a = await runPlanRaster(jobFor(t, measure_id), { budgetMs: 45000, now });
  assert.equal(a.done, false, 'the budget ran out after page 1');
  assert.deepEqual((await pagesOf(measure_id)).map(p => p.status), ['ready', 'queued']);
  const b = await runPlanRaster(jobFor(t, measure_id), { budgetMs: 45000, now: () => 0 }); // a frozen clock never spends it
  assert.equal(b.done, true); assert.deepEqual(b.result, { ready: 2, failed: 0 });
});

test('job: rotated fixture stores a px_per_pt that reproduces the raster size through rasterSize', async () => {
  const t = await tenant('r2@example.com');
  const { measure_id } = await open(t, ROT);
  const a = await runPlanRaster(jobFor(t, measure_id));
  assert.equal(a.done, true);
  const [p] = await pagesOf(measure_id);
  assert.equal(p.status, 'ready', p.error);
  const row = { crop_box: typeof p.crop_box === 'string' ? JSON.parse(p.crop_box) : p.crop_box, rotation: Number(p.rotation) };
  const want = rasterSize(row, Number(p.raster_px_per_pt));
  const img = await loadImage(await files.readLocal(p.raster_key));
  assert.deepEqual([img.width, img.height], [want.w, want.h]);
  assert.ok(img.width > img.height); // swapped by /Rotate 90
});

test('job: crop_box / rotation / width_pt / height_pt are rewritten from the renderer view (rotated fixture: [100,100,1700,2500], 90)', async () => {
  const t = await tenant('r2b@example.com');
  const { measure_id } = await open(t, ROT);
  // Poison the stored geometry: the job must replace it with pdfjs' view, not keep what the reader wrote.
  await q('UPDATE field_plan_pages SET crop_box=?, rotation=0, width_pt=1, height_pt=1 WHERE measure_id=?', [JSON.stringify([0, 0, 1728, 2592]), measure_id]);
  const a = await runPlanRaster(jobFor(t, measure_id));
  assert.equal(a.done, true);
  const [p] = await pagesOf(measure_id);
  assert.equal(p.status, 'ready', p.error);
  const crop = typeof p.crop_box === 'string' ? JSON.parse(p.crop_box) : p.crop_box;
  assert.deepEqual(crop, [100, 100, 1700, 2500]);
  assert.equal(Number(p.rotation), 90);
  assert.equal(Number(p.width_pt), 1600); assert.equal(Number(p.height_pt), 2400);
});

test('job: a raster whose size disagrees with the page box is failed with a clear message', async () => {
  const t = await tenant('r2c@example.com');
  const { measure_id } = await open(t, TWO);
  const real = raster.renderPage;
  raster.renderPage = async (bytes, i, o) => { const r = await real(bytes, i, o); return { ...r, width: r.width + 5 }; };
  try { await runPlanRaster(jobFor(t, measure_id)); } finally { raster.renderPage = real; }
  const [p] = await pagesOf(measure_id);
  assert.equal(p.status, 'failed');
  assert.match(p.error, /does not match the page box/);
  assert.equal(p.raster_key, null);
});

test('job: document not cached -> every queued page failed with "not cached", done:true', async () => {
  const t = await tenant('r3@example.com');
  const { measure_id, document_id } = await open(t, TWO);
  const doc = await one('SELECT * FROM field_documents WHERE id=?', [document_id]);
  fs.rmSync(files.localPath(doc.storage_key), { force: true });
  assert.equal(await files.readLocal(doc.storage_key), null);
  const r = await runPlanRaster(jobFor(t, measure_id));
  assert.equal(r.done, true); assert.deepEqual(r.result, { ready: 0, failed: 2 });
  const pages = await pagesOf(measure_id);
  assert.deepEqual(pages.map(p => p.status), ['failed', 'failed']);
  for (const p of pages) assert.match(p.error, /not cached/);
});

test('job: a page whose render throws is failed with its message and the next page still runs', async () => {
  const t = await tenant('r4@example.com');
  const { measure_id } = await open(t, TWO);
  const real = raster.renderPage;
  raster.renderPage = async (bytes, i, o) => { if (i === 0) throw new Error('boom render'); return real(bytes, i, o); };
  try {
    const a = await runPlanRaster(jobFor(t, measure_id), { budgetMs: 0 });
    assert.equal(a.done, false);
    const b = await runPlanRaster(jobFor(t, measure_id), { budgetMs: 0 });
    assert.equal(b.done, true); assert.deepEqual(b.result, { ready: 1, failed: 1 });
  } finally { raster.renderPage = real; }
  const pages = await pagesOf(measure_id);
  assert.deepEqual(pages.map(p => p.status), ['failed', 'ready']);
  assert.match(pages[0].error, /boom render/);
});

test('job: lock held elsewhere -> done:false, next about 30 s out, nothing rendered', async () => {
  const t = await tenant('r5@example.com');
  const { measure_id } = await open(t, TWO);
  let out;
  await withAdvisoryLock('field/plan-raster:' + measure_id, async () => { out = await runPlanRaster(jobFor(t, measure_id)); });
  assert.equal(out.done, false);
  const ms = out.next.getTime() - Date.now();
  assert.ok(ms > 20000 && ms <= 31000, String(ms));
  assert.deepEqual((await pagesOf(measure_id)).map(p => p.status), ['queued', 'queued']);
});

test('worker thread: the render matches the in-process render, a page that exceeds its timeout is rejected, and the next page still renders', async () => {
  const { renderPageThreaded } = await import('../src/field/plan-raster-thread.js');
  const direct = await renderPage(TWO, 0);
  const threaded = await renderPageThreaded(TWO, 0);
  assert.ok(Buffer.isBuffer(threaded.jpeg) && isJpeg(threaded.jpeg) && isJpeg(threaded.thumb));
  assert.deepEqual([threaded.width, threaded.height, threaded.px_per_pt, threaded.rotate, threaded.view], [direct.width, direct.height, direct.px_per_pt, direct.rotate, direct.view]);
  await assert.rejects(renderPageThreaded(TWO, 0, { timeoutMs: 1 }), /timed out/);
  const after = await renderPageThreaded(TWO, 1);
  assert.ok(isJpeg(after.jpeg));
  await assert.rejects(renderPageThreaded(TWO, 9), /page 10 does not exist/);
});

test('N7: when the worker thread cannot start, pages render inline and it is logged once; a real page error is still a failed page', async () => {
  const thread = await import('../src/field/plan-raster-thread.js');
  const broken = path.join(process.env.FILE_STORAGE_DIR, 'broken-worker.mjs');
  fs.writeFileSync(broken, 'throw new Error("worker module cannot load");\n');
  const real = thread.threadDeps.workerUrl;
  const logged = [];
  const origError = console.error;
  console.error = (...a) => { logged.push(a.map(String).join(' ')); };
  thread.threadDeps.workerUrl = new URL(`file://${broken.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}`);
  thread.resetThread();
  try {
    const one = await thread.renderPageThreaded(TWO, 0);
    assert.ok(isJpeg(one.jpeg), 'rendered inline');
    const two = await thread.renderPageThreaded(TWO, 1);
    assert.ok(isJpeg(two.jpeg));
    assert.equal(logged.filter(l => /plan raster worker could not start/.test(l)).length, 1, 'logged once');
    await assert.rejects(thread.renderPageThreaded(TWO, 9), /page 10 does not exist/, 'a real per-page failure stays a failure');
  } finally { console.error = origError; thread.threadDeps.workerUrl = real; thread.resetThread(); }
});

test('N7b: a Worker constructor that throws synchronously is a start failure: pages render inline, logged once', async () => {
  const thread = await import('../src/field/plan-raster-thread.js');
  const RealWorker = thread.threadDeps.Worker;
  const logged = [];
  const origError = console.error;
  console.error = (...a) => { logged.push(a.map(String).join(' ')); };
  thread.threadDeps.Worker = function ThrowingWorker() { throw new Error('ERR_WORKER_INIT_FAILED simulated'); };
  thread.resetThread();
  try {
    const one = await thread.renderPageThreaded(TWO, 0);
    assert.ok(isJpeg(one.jpeg), 'rendered inline');
    assert.equal(thread.threadState().inlineOnly, true);
    const two = await thread.renderPageThreaded(TWO, 1);
    assert.ok(isJpeg(two.jpeg));
    assert.equal(logged.filter(l => /plan raster worker could not start/.test(l) && /simulated/.test(l)).length, 1, 'logged once');
    await assert.rejects(thread.renderPageThreaded(TWO, 9), /page 10 does not exist/, 'a real per-page failure stays a failure');
  } finally { console.error = origError; thread.threadDeps.Worker = RealWorker; thread.resetThread(); }
});

test('N11: renders are one at a time, so a timeout fails only its own page; the idle stop is armed after a failure too', async () => {
  const { renderPageThreaded, threadState } = await import('../src/field/plan-raster-thread.js');
  const slow = renderPageThreaded(TWO, 0, { timeoutMs: 1 }); // times out
  const innocent = renderPageThreaded(TWO, 1); // queued behind it: must not be failed by the other page's timeout
  await assert.rejects(slow, /timed out/);
  const ok2 = await innocent;
  assert.ok(isJpeg(ok2.jpeg));
  await assert.rejects(renderPageThreaded(TWO, 9), /does not exist/);
  assert.equal(threadState().idleArmed, true, 'idle stop armed after a failure');
});
