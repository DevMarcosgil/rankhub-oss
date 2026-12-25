// src/field/plan-raster-worker.js - worker_thread entry: renders one PDF page per message with renderPage (plan-raster.js) so the pdfjs parse,
// the canvas draw and the JPEG encode run off the web process's event loop. Messages: { id, bytes, idx, kind } -> { id, ok, result | error }; kind 'text' runs pageText instead.
// It posts { ready: true } once its modules have loaded, so the parent can tell "could not start" from "a page failed".
// pdfjs runs in-thread inside this worker (see plan-raster.js), so nothing here needs a second worker.
import { parentPort } from 'node:worker_threads';
import { renderPage, pageText, countPdfPages } from './plan-raster.js';

parentPort.on('message', async ({ id, bytes, idx, kind }) => {
  try {
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const r = kind === 'count' ? await countPdfPages(buf) : kind === 'text' ? await pageText(buf, idx)
      : await renderPage(buf, idx, kind === 'thumbnail' ? { maxEdgePx: 240, quality: 75, thumbnailOnly: true }
        : kind === 'claim' ? { maxEdgePx: 1900, dpi: 155, quality: 90, strict: true } : undefined);
    parentPort.postMessage({ id, ok: true, result: r });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.message || e).slice(0, 400) });
  }
});
parentPort.postMessage({ ready: true });

