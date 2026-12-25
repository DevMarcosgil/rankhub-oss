// test/plan-pdf.pure.test.js - reads page size, rotation, crop box and Bluebeam /VP viewports from plan PDFs (pure, no DB, no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PDFDocument, PDFName, PDFString } from '@cantoo/pdf-lib';
import { readPdfPages, pageCount } from '../src/field/plan-pdf.js';
import { ratioText } from '../src/field/plan-scale.js';

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/plan/${name}`, import.meta.url));
const close = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${a} is not within ${tol} of ${b}`);

// Build a one-page PDF in memory whose /VP array holds the given viewport specs.
async function pdfWithViewports(specs) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([2592, 1728]);
  const ctx = doc.context;
  const nf = (u, c) => ctx.obj({ Type: 'NumberFormat', U: PDFString.of(u), C: c, D: 100, F: 'D' });
  const vps = specs.map((s) => {
    const vp = { Type: 'Viewport', BBox: s.bbox || [0, 0, 100, 100] };
    if (s.name) vp.Name = PDFString.of(s.name);
    if (s.nm) vp.NM = PDFString.of(s.nm);
    if (!s.noMeasure) {
      const m = { Type: 'Measure', Subtype: 'RL' };
      if (s.r) m.R = PDFString.of(s.r);
      if (!s.noX) m.X = [nf(s.unit || 'ft', s.c)];
      vp.Measure = ctx.register(ctx.obj(m));
    }
    return ctx.register(ctx.obj(vp));
  });
  page.node.set(PDFName.of('VP'), ctx.obj(vps));
  return doc.save();
}

test('fixture A: two pages, page 1 carries the 1 in = 20 ft viewport', async () => {
  const pages = await readPdfPages(fixture('two-pages.pdf'));
  assert.equal(pages.length, 2);
  const p1 = pages[0];
  assert.equal(p1.page_no, 1);
  assert.equal(p1.width_pt, 2592);
  assert.equal(p1.height_pt, 1728);
  assert.equal(p1.rotation, 0);
  assert.deepEqual(p1.crop_box, [0, 0, 2592, 1728]);
  assert.equal(p1.viewports.length, 1);
  const vp = p1.viewports[0];
  assert.equal(vp.id, 'abcdefghijklmnop');
  assert.equal(vp.name, 'Site');
  assert.deepEqual(vp.bbox_pt, [0, 0, 2592, 1728]);
  assert.equal(vp.ratio_text, '1 in = 20 ft');
  close(vp.ft_per_pt, 20 / 72);
  assert.equal(pages[1].page_no, 2);
  assert.deepEqual(pages[1].viewports, []);
});

test('fixture B: rotation 90 and crop box', async () => {
  const pages = await readPdfPages(fixture('rotated.pdf'));
  assert.equal(pages.length, 1);
  assert.equal(pages[0].rotation, 90);
  assert.deepEqual(pages[0].crop_box, [100, 100, 1700, 2500]);
  assert.equal(pages[0].width_pt, 1728);
  assert.equal(pages[0].height_pt, 2592);
  assert.deepEqual(pages[0].viewports, []);
});

test('pageCount', async () => {
  assert.equal(await pageCount(fixture('two-pages.pdf')), 2);
  assert.equal(await pageCount(fixture('rotated.pdf')), 1);
});

test('a non-PDF buffer throws "not a PDF"', async () => {
  await assert.rejects(() => readPdfPages(Buffer.from('hello, this is plain text')), /not a PDF/i);
  await assert.rejects(() => pageCount(Buffer.from('hello')), /not a PDF/i);
  await assert.rejects(() => readPdfPages(Buffer.alloc(0)), /not a PDF/i);
});

test('/R text and /X factor disagree by more than 1 %: the factor wins, the text is kept', async () => {
  const [p] = await readPdfPages(await pdfWithViewports([{ r: '1 in = 20 ft', c: 30 / 72 }]));
  close(p.viewports[0].ft_per_pt, 30 / 72);
  assert.equal(p.viewports[0].ratio_text, '1 in = 20 ft');
});

test('/R text within 1 % of the factor: the factor is still the value, the text is kept', async () => {
  const c = (20 / 72) * 1.005;
  const [p] = await readPdfPages(await pdfWithViewports([{ r: '1 in = 20 ft', c }]));
  close(p.viewports[0].ft_per_pt, c, 1e-12);
  assert.equal(p.viewports[0].ratio_text, '1 in = 20 ft');
});

test('/R text that does not parse: ratio_text comes from the factor', async () => {
  const [p] = await readPdfPages(await pdfWithViewports([{ r: 'Scale: big', c: 0.25 }]));
  close(p.viewports[0].ft_per_pt, 0.25);
  assert.equal(p.viewports[0].ratio_text, ratioText(0.25));
  const [q] = await readPdfPages(await pdfWithViewports([{ c: 0.25 }]));
  assert.equal(q.viewports[0].ratio_text, ratioText(0.25));
});

test('units other than ft convert to feet per point', async () => {
  const target = 20 / 72;
  const specs = [
    { unit: 'in', c: target * 12 },
    { unit: 'm', c: target / 3.28084 },
    { unit: 'cm', c: (target / 3.28084) * 100 },
    { unit: 'mm', c: (target / 3.28084) * 1000 },
  ];
  const [p] = await readPdfPages(await pdfWithViewports(specs));
  assert.equal(p.viewports.length, 4);
  for (const v of p.viewports) close(v.ft_per_pt, target);
});

test('viewports without /Measure or without /X are skipped; id and name fall back', async () => {
  const bytes = await pdfWithViewports([
    { noMeasure: true, nm: 'skipme1' },
    { noX: true, nm: 'skipme2', r: '1 in = 10 ft' },
    { c: 0.5, bbox: [10, 20, 300, 400] },
    { c: 0.25, nm: 'named-one', name: 'Roof A' },
  ]);
  const [p] = await readPdfPages(bytes);
  assert.equal(p.viewports.length, 2);
  assert.equal(p.viewports[0].id, 'vp2');
  assert.equal(p.viewports[0].name, 'Untitled');
  assert.deepEqual(p.viewports[0].bbox_pt, [10, 20, 300, 400]);
  assert.equal(p.viewports[1].id, 'named-one');
  assert.equal(p.viewports[1].name, 'Roof A');
});
