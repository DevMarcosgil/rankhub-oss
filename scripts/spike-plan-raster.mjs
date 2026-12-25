// Spike: prove pdfjs-dist renders page 1 in Node 22 ESM through @napi-rs/canvas. Usage: node scripts/spike-plan-raster.mjs <pdf> [out.jpg]
// Prints: width height ms rssMB
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const PDFJS_DIR = new URL('../node_modules/pdfjs-dist/', import.meta.url);

// pdfjs 6.x takes a canvas factory CLASS via getDocument({ CanvasFactory }); it is constructed as new CanvasFactory({ ownerDocument, enableHWA }).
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

const [pdfPath, outPath = 'out.jpg'] = process.argv.slice(2);
if (!pdfPath) { console.error('usage: node scripts/spike-plan-raster.mjs <pdf> [out.jpg]'); process.exit(2); }

const t0 = Date.now();
// Node: pdfjs forces its worker off (fake worker, loaded from workerSrc); point workerSrc at the legacy worker explicitly.
pdfjs.GlobalWorkerOptions.workerSrc = new URL('legacy/build/pdf.worker.mjs', PDFJS_DIR).href;
const task = pdfjs.getDocument({
  data: new Uint8Array(readFileSync(pdfPath)),
  useSystemFonts: false,
  isEvalSupported: false,
  disableFontFace: true,
  standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', PDFJS_DIR)), // plain fs path WITH trailing slash: pdfjs Node build does fs.readFile(url + name), a file:// string fails
  CanvasFactory: NodeCanvasFactory,
});
const doc = await task.promise;
try {
  const page = await doc.getPage(1);
  const base = page.getViewport({ scale: 1 });
  const longest = Math.max(base.width, base.height);
  const scale = Math.min(150 / 72, 4000 / longest);
  const viewport = page.getViewport({ scale });
  const factory = new NodeCanvasFactory();
  const cc = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  await page.render({ canvas: cc.canvas, canvasContext: cc.context, viewport, background: 'white' }).promise;
  writeFileSync(outPath, await cc.canvas.encode('jpeg', 85));
  const w = cc.canvas.width, h = cc.canvas.height;
  page.cleanup();
  factory.destroy(cc);
  console.log(w, h, Date.now() - t0, Math.round(process.memoryUsage().rss / 1048576));
} finally {
  await task.destroy(); // PDFDocumentProxy has no destroy() in 6.x; the loading task owns it
}
