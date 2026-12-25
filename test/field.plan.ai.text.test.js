// test/field.plan.ai.text.test.js - the PDF text layer sent with each sheet image (src/field/plan-raster.js pageText, src/field/plan-ai.js sheetText).
// No database and no Claude call: a small PDF is built here with pdf-lib, with words on two baselines and one markup (annotation) label.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, PDFString, StandardFonts } from '@cantoo/pdf-lib';
import { pageText } from '../src/field/plan-raster.js';
import { pageTextThreaded } from '../src/field/plan-raster-thread.js';

const AI = await import('../src/field/plan-ai.js');

async function samplePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  page.drawText('SCALE: 1/8" = 1\'-0"', { x: 300, y: 50, size: 6, font });
  page.drawText('Level 02 HVAC', { x: 50, y: 50, size: 6, font });
  page.drawText('TPO membrane over polyiso', { x: 50, y: 300, size: 10, font });
  const annot = doc.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [100, 100, 200, 200], Contents: PDFString.of('Carpet 2 944 sf') });
  page.node.set(PDFName.of('Annots'), doc.context.obj([doc.context.register(annot)]));
  return Buffer.from(await doc.save());
}

test('pageText joins words by baseline, top to bottom then left to right, and adds markup labels', async () => {
  const r = await pageText(await samplePdf(), 0);
  assert.deepEqual(r.text.split('\n'), ['TPO membrane over polyiso', 'Level 02 HVAC SCALE: 1/8" = 1\'-0"']);
  assert.equal(r.markups, 'Carpet 2 944 sf');
  assert.equal(r.truncated, false);
});

test('pageText cuts at maxChars and says so', async () => {
  const r = await pageText(await samplePdf(), 0, { maxChars: 10 });
  assert.equal(r.text, 'TPO membra');
  assert.equal(r.markups, '');
  assert.equal(r.truncated, true);
});

test('pageText refuses a page that does not exist', async () => {
  await assert.rejects(pageText(await samplePdf(), 3), /page 4 does not exist/);
});

test('the worker thread returns the same text as the in-process read', async () => {
  const pdf = await samplePdf();
  assert.deepEqual(await pageTextThreaded(pdf, 0), await pageText(pdf, 0));
});

test('sheetText builds the block sent with the image, and is empty when there is nothing to send', async () => {
  const block = await AI.sheetText(await samplePdf(), 1);
  assert.match(block, /^Text stored in the PDF for this sheet/);
  assert.match(block, /SCALE: 1\/8" = 1'-0"/);
  assert.match(block, /Markup labels on this sheet:\nCarpet 2 944 sf/);
  assert.equal(await AI.sheetText(null, 1), '');
  // a PDF problem never fails the paid sheet: the image goes alone
  assert.equal(await AI.sheetText(Buffer.from('not a pdf'), 1), '');
});

test('the sheet prompt asks for every printed scale, including view labels, and a long scale list is accepted', () => {
  assert.match(AI.SHEET_SYSTEM, /view label/);
  const scales = 'Site Plan 1" = 40\'-0"; Profile HORIZ. 1" = 20\', VERT. 1" = 2\'; Level 02 HVAC 1/8" = 1\'-0"';
  const v = AI.validateSheet({ sheet_number: 'A1.01', sheet_title: 'SITE PLAN', printed_scale: scales, items: [], questions: [] });
  assert.equal(v.ok, true);
  assert.equal(v.value.printed_scale, scales);
});
