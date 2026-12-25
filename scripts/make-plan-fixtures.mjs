// scripts/make-plan-fixtures.mjs - builds the two tiny plan PDFs used by test/plan-pdf.pure.test.js.
//   node scripts/make-plan-fixtures.mjs   (run on the Linux CI host, never the laptop)
// Output: test/fixtures/plan/two-pages.pdf and test/fixtures/plan/rotated.pdf. pdf-lib stamps a creation date and a
// random document ID, so a re-run gives different bytes; the tests only read the structure, which is stable.
import { PDFDocument, PDFName, PDFString, rgb, degrees } from '@cantoo/pdf-lib';
import fs from 'node:fs';

const OUT = new URL('../test/fixtures/plan/', import.meta.url);
fs.mkdirSync(OUT, { recursive: true });

// A Bluebeam-style viewport: page /VP [ ref ] -> /Viewport { /BBox /Name /NM /Measure -> /Measure /Subtype /RL /R /X /D /A }.
function numberFormat(ctx, unit, c) {
  return ctx.obj({ Type: 'NumberFormat', U: PDFString.of(unit), C: c, D: 100, F: 'D' });
}
function addViewport(doc, page, { bbox, name, nm, ratio, ftPerPt }) {
  const ctx = doc.context;
  const measure = ctx.register(ctx.obj({
    Type: 'Measure',
    Subtype: 'RL',
    R: PDFString.of(ratio),
    X: [numberFormat(ctx, 'ft', ftPerPt)],
    D: [numberFormat(ctx, 'ft', 1)],
    A: [numberFormat(ctx, 'sq ft', 1)],
  }));
  const viewport = ctx.register(ctx.obj({
    Type: 'Viewport',
    BBox: bbox,
    Name: PDFString.of(name),
    NM: PDFString.of(nm),
    Measure: measure,
  }));
  page.node.set(PDFName.of('VP'), ctx.obj([viewport]));
}

function drawSheet(page) {
  const { width, height } = page.getSize();
  page.drawRectangle({ x: 72, y: 72, width: width - 144, height: height - 144, borderWidth: 2, borderColor: rgb(0, 0, 0) });
  page.drawLine({ start: { x: 72, y: 72 }, end: { x: width - 72, y: height - 72 }, thickness: 1, color: rgb(0.3, 0.3, 0.3) });
  page.drawLine({ start: { x: 72, y: height - 72 }, end: { x: width - 72, y: 72 }, thickness: 1, color: rgb(0.3, 0.3, 0.3) });
}

// Fixture A: two 36x24 in sheets. Sheet 1 has one 1 in = 20 ft viewport; sheet 2 has none.
{
  const doc = await PDFDocument.create();
  const p1 = doc.addPage([2592, 1728]);
  const p2 = doc.addPage([2592, 1728]);
  drawSheet(p1);
  drawSheet(p2);
  addViewport(doc, p1, { bbox: [0, 0, 2592, 1728], name: 'Site', nm: 'abcdefghijklmnop', ratio: '1 in = 20 ft', ftPerPt: 0.27777778 });
  fs.writeFileSync(new URL('two-pages.pdf', OUT), await doc.save({ useObjectStreams: false }));
}

// Fixture B: one portrait 24x36 in sheet, rotated 90, with a CropBox inside the MediaBox.
{
  const doc = await PDFDocument.create();
  const p = doc.addPage([1728, 2592]);
  drawSheet(p);
  p.setRotation(degrees(90));
  p.setCropBox(100, 100, 1600, 2400); // x, y, width, height -> [100 100 1700 2500]
  fs.writeFileSync(new URL('rotated.pdf', OUT), await doc.save({ useObjectStreams: false }));
}
console.log('plan fixtures written');
