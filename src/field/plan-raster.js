// src/field/plan-raster.js - renders one PDF page to a JPEG (+ 320 px thumbnail) with pdfjs-dist and @napi-rs/canvas (Task 0 spike recipe).
// Static imports on purpose: a missing canvas binary or pdfjs build throws at module load, so a test file importing this fails loudly.
// The raster is the page WITH /Rotate applied and clipped to the CropBox (pdfjs' viewport is CropBox based), px_per_pt pixels per pt.
// px_per_pt = min(dpi / 72, maxEdgePx / longest crop edge), rounded to 6 decimals (the DECIMAL(10,6) column). renderPage also returns
// pdfjs' view ([x0,y0,x1,y1]) and rotate: the job stores THOSE as crop_box / rotation, so the image and the editor's mapping share one source.
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const PDFJS_DIR = new URL('../../node_modules/pdfjs-dist/', import.meta.url);
export const THUMB_W = 320;

// pdfjs 6.x takes a canvas factory CLASS via getDocument({ CanvasFactory }); it is built as new CanvasFactory({ ownerDocument, enableHWA }).
class NodeCanvasFactory {
  create(width, height) {
    if (width <= 0 || height <= 0) throw new Error('Invalid canvas size');
    const canvas = createCanvas(width, height);
    return { canvas, context: canvas.getContext('2d') };
  }
  reset(cc, width, height) {
    if (!cc.canvas) throw new Error('Canvas is not specified');
    cc.canvas.width = width;
    cc.canvas.height = height;
  }
  destroy(cc) {
    if (!cc.canvas) return;
    cc.canvas.width = cc.canvas.height = 0;
    cc.canvas = null;
    cc.context = null;
  }
}

try {
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('legacy/build/pdf.worker.mjs', PDFJS_DIR).href; // Node: pdfjs runs the worker in-thread from this module
} catch (e) {
  throw new Error(`plan raster unavailable: ${e.message}`);
}

// Claim attachments are opened in the raster worker, not parsed by pdf-lib in the web process.
export async function countPdfPages(bytes) {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false, disableFontFace: true });
  try { return (await task.promise).numPages; }
  finally { await task.destroy().catch(() => {}); }
}

export async function renderPage(bytes, pageIndex, { maxEdgePx = 4000, dpi = 150, quality = 85, thumbnailOnly = false, strict = false } = {}) {
  const idx = Number(pageIndex);
  if (!Number.isInteger(idx) || idx < 0) throw new Error('page index must be a whole number from 0');
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', PDFJS_DIR)), // plain fs path WITH trailing slash (a file:// string fails in the Node build)
    CanvasFactory: NodeCanvasFactory,
    ...(strict ? { stopAtErrors: true } : {}),
    ...(thumbnailOnly ? { maxImageSize: 16000000 } : {}),
  });
  const factory = new NodeCanvasFactory();
  let page = null, cc = null, thumbCc = null;
  try {
    let doc;
    try { doc = await task.promise; } catch (e) { throw new Error(`plan raster unavailable: ${String(e.message || e).slice(0, 300)}`); }
    if (idx >= doc.numPages) throw new Error(`page ${idx + 1} does not exist (the PDF has ${doc.numPages})`);
    page = await doc.getPage(idx + 1);
    const base = page.getViewport({ scale: 1 }); // CropBox size, /Rotate applied
    const longest = Math.max(base.width, base.height);
    const pxPerPt = Math.round(Math.min(dpi / 72, maxEdgePx / longest) * 1e6) / 1e6;
    const viewport = page.getViewport({ scale: pxPerPt });
    const view = page.view.map(Number); // [x0, y0, x1, y1] CropBox clipped to the MediaBox, normalised by pdfjs
    const rotate = Number(page.rotate) || 0;
    // The canvas is pdfjs' own viewport size (rounded), NOT rasterSize: the job checks rasterSize(view, rotate) against it, so a
    // disagreement between the two mappings fails the page instead of stretching the image.
    const w = Math.max(1, Math.min(maxEdgePx, Math.round(viewport.width))), h = Math.max(1, Math.min(maxEdgePx, Math.round(viewport.height)));
    cc = factory.create(w, h);
    await page.render({ canvas: cc.canvas, canvasContext: cc.context, viewport, background: 'white' }).promise;
    const jpeg = await cc.canvas.encode('jpeg', quality);
    if (thumbnailOnly) return jpeg;
    const th = Math.max(1, Math.round(h * THUMB_W / w));
    thumbCc = factory.create(THUMB_W, th);
    thumbCc.context.drawImage(cc.canvas, 0, 0, THUMB_W, th);
    const thumb = await thumbCc.canvas.encode('jpeg', 70);
    return { jpeg, thumb, px_per_pt: pxPerPt, width: w, height: h, view, rotate };
  } finally {
    try { page?.cleanup(); } catch { /* the page is going away with the task */ }
    if (thumbCc) factory.destroy(thumbCc);
    if (cc) factory.destroy(cc);
    await task.destroy().catch(() => {});
  }
}

// The text a PDF page carries, for the AI to read exact characters instead of guessing small print from the image. Words are joined into lines by
// their baseline (2 pt tolerance), top to bottom, then left to right; the order can still be off on rotated text, and it can include text that other
// drawing covers. Markups (annotations) add their label text, for example a Bluebeam area label. Both are cut at `maxChars`.
export const TEXT_MAX_CHARS = 12000;
export async function pageText(bytes, pageIndex, { maxChars = TEXT_MAX_CHARS } = {}) {
  const idx = Number(pageIndex);
  if (!Number.isInteger(idx) || idx < 0) throw new Error('page index must be a whole number from 0');
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: false, isEvalSupported: false, disableFontFace: true,
    standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', PDFJS_DIR)) });
  let page = null;
  try {
    const doc = await task.promise;
    if (idx >= doc.numPages) throw new Error(`page ${idx + 1} does not exist (the PDF has ${doc.numPages})`);
    page = await doc.getPage(idx + 1);
    const content = await page.getTextContent();
    const words = content.items.filter(it => typeof it.str === 'string' && it.str.trim())
      .map(it => ({ x: Number(it.transform[4]) || 0, y: Number(it.transform[5]) || 0, s: it.str.replace(/\s+/g, ' ').trim() }))
      .sort((a, b) => b.y - a.y || a.x - b.x);
    const lines = [];
    for (const w of words) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - w.y) <= 2) last.parts.push(w); else lines.push({ y: w.y, parts: [w] });
    }
    const text = lines.map(l => l.parts.sort((a, b) => a.x - b.x).map(p => p.s).join(' ')).join('\n');
    const annots = await page.getAnnotations({ intent: 'display' });
    const seen = new Set();
    const markups = [];
    for (const a of annots) {
      const t = String(a?.contentsObj?.str || a?.contents || '').replace(/\s+/g, ' ').trim();
      if (t && !seen.has(t)) { seen.add(t); markups.push(t); }
    }
    const cut = (t, n) => (t.length > n ? { t: t.slice(0, n), cut: true } : { t, cut: false });
    const a1 = cut(text, maxChars), a2 = cut(markups.join('\n'), Math.max(0, maxChars - a1.t.length));
    return { text: a1.t, markups: a2.t, truncated: a1.cut || a2.cut };
  } finally {
    try { page?.cleanup(); } catch { /* the page is going away with the task */ }
    await task.destroy().catch(() => {});
  }
}

