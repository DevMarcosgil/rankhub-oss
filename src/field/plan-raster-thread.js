// src/field/plan-raster-thread.js - renderPageThreaded(bytes, pageIndex, { timeoutMs }): the same result as plan-raster.js renderPage, computed in
// a worker_thread (plan-raster-worker.js). Measured on rea-lab with the 8-page sample Takeoff.pdf: rendering in the web process stalled its event
// loop for 0.3 to 2.8 s per page, which also blocks the job lease heartbeat and every request. In the worker the main loop only copies the bytes.
// One lazy worker is shared and renders ONE page at a time (requests queue), so a timeout can only fail the page that timed out. The worker is restarted
// after a timeout or crash and stopped after IDLE_MS without work. A page that takes longer than timeoutMs rejects with a plain Error (the raster job marks
// that page failed). If the worker cannot START (its module fails to load, or it exits before saying it is ready) the page is rendered in-process, once
// logged, and the process stays inline from then on: a worker problem must not turn every page into a failed page. A real render error (bad page, bad PDF)
// stays a failed page. PLAN_RASTER_INLINE=1 renders in-process by choice.
import { Worker } from 'node:worker_threads';
import { renderPage, pageText } from './plan-raster.js';

export const PAGE_TIMEOUT_MS = 60000;
const IDLE_MS = 15000;
// Test seam: the worker module URL and the Worker constructor.
export const threadDeps = { workerUrl: new URL('./plan-raster-worker.js', import.meta.url), Worker };
let worker = null, ready = false, idle = null, seq = 0, inlineOnly = false, tail = Promise.resolve();
const pending = new Map();

export function threadState() { return { running: !!worker, idleArmed: !!idle && !idle._destroyed, inlineOnly }; }
export function resetThread() {
  clearTimeout(idle); idle = null;
  if (worker) { const w = worker; worker = null; w.terminate().catch(() => {}); }
  for (const p of pending.values()) { clearTimeout(p.timer); }
  pending.clear(); ready = false; inlineOnly = false; tail = Promise.resolve();
}

// Rejects the requests that were sent to worker w (a restarted worker's requests are untouched).
function drop(w, error) {
  for (const [id, p] of pending) if (p.w === w) { pending.delete(id); clearTimeout(p.timer); p.reject(error); }
}
function start() {
  if (worker) return worker;
  let w;
  try { w = new threadDeps.Worker(threadDeps.workerUrl, { resourceLimits: { maxOldGenerationSizeMb: 1536 } }); }
  catch (e) { const err = new Error(`plan raster worker could not be created: ${String(e?.message || e).slice(0, 200)}`); err.startup = true; throw err; } // a constructor that throws is a start failure: render inline
  const state = { ready: false };
  w.unref();
  w.on('message', (m) => {
    if (m.ready) { state.ready = true; if (worker === w) ready = true; return; }
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id); clearTimeout(p.timer);
    if (!m.ok) return p.reject(new Error(m.error));
    if (p.kind === 'thumbnail') return p.resolve(Buffer.from(m.result));
    p.resolve(['text', 'count'].includes(p.kind) ? m.result : { ...m.result, jpeg: Buffer.from(m.result.jpeg), thumb: Buffer.from(m.result.thumb) });
  });
  const gone = (e) => {
    if (worker === w) { worker = null; ready = false; }
    const err = new Error(`plan raster worker stopped: ${String(e?.message || e || 'exit').slice(0, 200)}`);
    err.startup = !state.ready; // it never said it was ready: it could not start
    drop(w, err);
  };
  w.on('error', gone);
  w.on('exit', (code) => gone(`exit ${code}`));
  worker = w; ready = false;
  return w;
}
function armIdle() {
  clearTimeout(idle);
  idle = setTimeout(() => { idle = null; if (!pending.size && worker) { const w = worker; worker = null; ready = false; w.terminate().catch(() => {}); } }, IDLE_MS);
  idle.unref();
}

function dispatch(bytes, pageIndex, timeoutMs, kind = 'render') {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const w = start();
    const timer = setTimeout(() => {
      pending.delete(id);
      if (worker === w) { worker = null; ready = false; }
      w.terminate().catch(() => {});
      drop(w, new Error('page render was stopped'));
      reject(new Error(`page render timed out after ${timeoutMs >= 1000 ? Math.round(timeoutMs / 1000) : timeoutMs / 1000} s`));
    }, timeoutMs);
    pending.set(id, { w, resolve, reject, timer, kind });
    const copy = new Uint8Array(bytes.byteLength); copy.set(bytes);
    w.postMessage({ id, bytes: copy, idx: pageIndex, kind }, [copy.buffer]);
  });
}

function queued(bytes, pageIndex, timeoutMs, kind) {
  const inline = () => {
    if (kind === 'thumbnail') return renderPage(bytes, 0, { maxEdgePx: 240, quality: 75, thumbnailOnly: true });
    return kind === 'text' ? pageText(bytes, pageIndex) : renderPage(bytes, pageIndex);
  };
  const strict = kind === 'count' || kind === 'claim';
  if (!strict && (inlineOnly || process.env.PLAN_RASTER_INLINE === '1')) return inline();
  const job = async () => {
    if (inlineOnly && !strict) return inline();
    try { return await dispatch(bytes, pageIndex, timeoutMs, kind); }
    catch (e) {
      if (e.startup && !strict) {
        inlineOnly = true;
        console.error(`plan raster worker could not start (${e.message}); rendering pages in the web process from now on`);
        return inline();
      }
      throw e;
    } finally { armIdle(); }
  };
  const run = tail.then(job, job); // one page at a time
  tail = run.catch(() => {});
  return run;
}

export function renderThumbnailThreaded(bytes) {
  return queued(bytes, 0, 15000, 'thumbnail');
}

export function renderPageThreaded(bytes, pageIndex, { timeoutMs = PAGE_TIMEOUT_MS } = {}) {
  return queued(bytes, pageIndex, timeoutMs, 'render');
}

// The page's text layer and markup labels (plan-raster.js pageText), read in the same worker so a large page does not stall the web process.
export function pageTextThreaded(bytes, pageIndex, { timeoutMs = 30000 } = {}) {
  return queued(bytes, pageIndex, timeoutMs, 'text');
}



// Claim PDFs may contain untrusted user uploads, so never fall back to parsing them inline.
export function countClaimPages(bytes) { return queued(bytes, 0, 9000, 'count'); }
export function rasterClaimPage(bytes, index) { return queued(bytes, index, 9000, 'claim'); }
