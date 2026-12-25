// test/field.rep-signature-caption.pure.test.js - RX-w3-39, no database. One "Name, Company" rule for the settings preview, the
// customer page and the PDF, and the honest font note: the page uses a script stack from the viewer's device, the PDF an italic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const R = await import('../src/field/rep-signature.js');
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('signatureCaption: "Name, Company"; no company means the name alone; blank means nothing', () => {
  assert.equal(R.signatureCaption('Ada Lovelace', 'Acme Roofing'), 'Ada Lovelace, Acme Roofing');
  assert.equal(R.signatureCaption('  Ada Lovelace ', '  Acme Roofing  '), 'Ada Lovelace, Acme Roofing');
  assert.equal(R.signatureCaption('Ada Lovelace', ''), 'Ada Lovelace');
  assert.equal(R.signatureCaption('Ada Lovelace', null), 'Ada Lovelace');
  assert.equal(R.signatureCaption('', 'Acme Roofing'), '');
  assert.equal(R.signatureCaption(null, 'Acme Roofing'), '');
});

test('the PDF and the settings tool use signatureCaption; the page prints the same text', () => {
  assert.match(read('src/field/pdf.js'), /signatureCaption\(rep\.text, company\)/);
  assert.match(read('src/tools/field-jn109.js'), /repSig\.signatureCaption\(mySig, company\)/);
  const page = read('views/public/proposal.ejs');
  assert.match(page, /repCompanyName: p\.rep_signature\?\.company \?\? b\.name/);
  assert.match(read('views/partials/roofr-rep-signature.ejs'), /<%= repSignatureName %><%= repCompanyName \? ', ' \+ repCompanyName : '' %>/);
});

test('the PDF contains a script signature image and the preview uses the same bundled font', async () => {
  const { PDFDocument, StandardFonts } = await import('@cantoo/pdf-lib');
  const { repSignatureBlock } = await import('../src/field/pdf.js');
  const doc = await PDFDocument.create(), page = doc.addPage();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const captions = [];
  await repSignatureBlock({ page, y: 600, need() {}, space() {}, text(s) { captions.push(s); } },
    { doc, bold }, { text: 'Ángela Rivera' }, 'Acme Roofing');
  const bytes = await doc.save({ useObjectStreams: false });
  assert.match(Buffer.from(bytes).toString('latin1'), /\/Subtype \/Image/);
  assert.ok(captions.includes('Ángela Rivera, Acme Roofing'));
  for (const view of ['views/public/proposal.ejs', 'views/tools/field-settings.ejs']) {
    assert.match(read(view), /signature-font.css/);
  }
  assert.ok(fs.existsSync('public/fonts/allura/Allura-Regular.ttf'));
});
