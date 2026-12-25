import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName, StandardFonts } from '@cantoo/pdf-lib';
import { countClaimPages, rasterClaimPage, resetThread } from '../src/field/plan-raster-thread.js';
import { createCanvas } from '@napi-rs/canvas';
import { claimPacketPdf, selectedIds, CLAIM_PACKET_LIMITS } from '../src/field/claim-packet-pdf.js';

const count = async bytes => (await PDFDocument.load(bytes)).getPageCount();
const jpeg = createCanvas(100, 50).toBuffer('image/jpeg');
const pdf = async (pages, active = false) => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) doc.addPage().drawText('Synthetic source page ' + (i + 1), { font });
  if (active) doc.addJavaScript('demo', 'void 0;');
  return Buffer.from(await doc.save());
};
test('strict distinct selections, no silent drops', () => {
  assert.deepEqual(selectedIds(['12', '4', '12'], 3), [12, 4]);
  assert.deepEqual(selectedIds(undefined, 3), []);
  for (const x of ['1e3', '-2', '0', {}, '999999999999999999']) assert.throws(() => selectedIds(x, 3));
  assert.throws(() => selectedIds(['1', '2'], 1), /at most/);
});
test('one cover, actual estimate pages, selected photo sheet and every selected PDF page in order; no source actions', async () => {
  const calls = [];
  const bytes = await claimPacketPdf({
    estimatePdf: await pdf(2), brand: { name: 'Sample Contractor' }, job: { address: '100 Example Way' },
    estimate: { name: 'Storm repair', revision: 2 },
    photos: [{ jpeg, caption: 'Soffit detail' }, { jpeg, caption: 'Wide view' }],
    documents: [{ name: 'Carrier scope.pdf', bytes: await pdf(2, true) }, { name: 'Notes.pdf', bytes: await pdf(1) }],
    countPages: count, raster: async (bytes, index) => { calls.push([bytes.length, index]); return { jpeg }; },
  });
  const result = await PDFDocument.load(bytes);
  assert.equal(result.getPageCount(), 7);
  assert.deepEqual(calls.map(x => x[1]), [0, 1, 0]);
  assert.equal(result.catalog.has(PDFName.of('Names')), false);
});
test('encrypted or corrupt, over-limit, and failed pages stop the entire packet rather than omit evidence', async () => {
  const estimatePdf = await pdf(1);
  const tooMany = await pdf(CLAIM_PACKET_LIMITS.pages + 1);
  for (const bytes of [Buffer.from('not a pdf'), tooMany]) {
    await assert.rejects(claimPacketPdf({ estimatePdf, countPages: count, documents: [{ name: 'Attachment.pdf', bytes }], raster: async () => assert.fail('must refuse before rendering') }), /Attachment.pdf/);
  }
  await assert.rejects(claimPacketPdf({ estimatePdf, countPages: count, documents: [{ name: 'Evidence.pdf', bytes: await pdf(1) }], raster: async () => { throw Error('bad page'); } }), /Evidence.pdf.*page 1/);
});

test('renders real supporting PDF pages off the request thread, with correct rotation', async (t) => {
  t.after(resetThread);
  const source = await PDFDocument.create();
  const { degrees } = await import('@cantoo/pdf-lib');
  const p = source.addPage([360, 540]);
  p.setRotation(degrees(90));
  p.drawText('Synthetic carrier evidence');
  const bytes = await source.save();
  assert.equal(await countClaimPages(bytes), 1);
  const rendered = await rasterClaimPage(bytes, 0);
  assert.ok(rendered.width > rendered.height);
  const packet = await claimPacketPdf({ estimatePdf: await pdf(1), documents: [{ name: 'Carrier.pdf', bytes }], countPages: countClaimPages, raster: rasterClaimPage });
  assert.equal((await PDFDocument.load(packet)).getPageCount(), 3);
});
