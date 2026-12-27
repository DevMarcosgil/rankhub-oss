// Brain file-conversion stage — routing + converter contract (pure, no DB).
// The stage (src/harness/brain/convert.js) converts ONLY PDF/DOCX/XLSX/PPTX;
// audio must never route to a converter (MarkItDown's audio path sends files
// to Google's Web Speech API), images have no text extraction here, and
// HTML/MD/CSV keep their existing passthrough. These tests pin that scope and
// the converter result contract the ingest pipeline relies on.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const CONVERT = await import('../src/harness/brain/convert.js');
const { config } = await import('../src/config.js');

const savedCmd = config.brainMarkitdownCmd;
after(() => { CONVERT.registerConverter(null); config.brainMarkitdownCmd = savedCmd; });

test('conversion scope is exactly PDF/DOCX/XLSX/PPTX by mime', () => {
  assert.equal(CONVERT.conversionKind({ mime: 'application/pdf' }), 'pdf');
  assert.equal(CONVERT.conversionKind({ mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'docx');
  assert.equal(CONVERT.conversionKind({ mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'xlsx');
  assert.equal(CONVERT.conversionKind({ mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }), 'pptx');
  assert.equal(CONVERT.conversionKind({ mime: 'application/pdf; charset=binary' }), 'pdf', 'mime parameters do not break routing');
});

test('audio, images, HTML, MD, CSV and archives never route to a converter', () => {
  for (const mime of ['audio/mpeg', 'audio/wav', 'image/jpeg', 'image/png', 'text/html', 'text/markdown', 'text/csv', 'text/plain', 'application/zip', 'application/octet-stream', 'video/mp4', '']) {
    assert.equal(CONVERT.conversionKind({ mime }), null, `${mime || '(empty)'} must not convert`);
  }
  // The extension fallback cannot smuggle media in either: only the four
  // document extensions resolve, and a media title stays out.
  assert.equal(CONVERT.conversionKind({ mime: '', title: 'call-recording.mp3' }), null);
  assert.equal(CONVERT.conversionKind({ mime: '', title: 'roof-photo.jpg' }), null);
  assert.equal(CONVERT.conversionKind({ mime: '', title: 'page.html' }), null);
});

test('extension fallback covers a missing or generic mime for the four formats', () => {
  assert.equal(CONVERT.conversionKind({ mime: '', title: 'Proposal #20.pdf' }), 'pdf');
  assert.equal(CONVERT.conversionKind({ mime: 'application/octet-stream', title: 'bid.docx' }), 'docx');
  assert.equal(CONVERT.conversionKind({ mime: null, title: 'Workbook.XLSX' }), 'xlsx');
  assert.equal(CONVERT.conversionKind({ mime: null, title: 'Deck.pptx' }), 'pptx');
});

test('a registered converter receives the buffer + kind and its text is returned', async () => {
  const seen = [];
  CONVERT.registerConverter(async ({ buffer, kind }) => { seen.push({ n: buffer.length, kind }); return '# Converted\n\nbody'; });
  const r = await CONVERT.convertToMarkdown({ buffer: Buffer.from('%PDF-fake'), mime: 'application/pdf', title: 'x.pdf' });
  assert.equal(r.ok, true);
  assert.equal(r.text, '# Converted\n\nbody');
  assert.equal(r.kind, 'pdf');
  assert.deepEqual(seen, [{ n: 9, kind: 'pdf' }]);
  CONVERT.registerConverter(null);
});

test('a failing registered converter surfaces its code instead of throwing', async () => {
  CONVERT.registerConverter(async () => { throw Object.assign(new Error('boom'), { code: 'conversion_timeout' }); });
  const r = await CONVERT.convertToMarkdown({ buffer: Buffer.from('x'), mime: 'application/pdf' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'conversion_timeout');
  CONVERT.registerConverter(null);
});

test('an out-of-scope file is refused as not_convertible, and empty bytes fail honestly', async () => {
  const r1 = await CONVERT.convertToMarkdown({ buffer: Buffer.from('x'), mime: 'audio/mpeg', title: 'call.mp3' });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'not_convertible');
  const r2 = await CONVERT.convertToMarkdown({ buffer: Buffer.alloc(0), mime: 'application/pdf' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'conversion_failed');
});

test('a missing markitdown binary reports conversion_unavailable (never a fake success)', async () => {
  CONVERT.registerConverter(null);
  config.brainMarkitdownCmd = '/nonexistent/path/markitdown';
  const r = await CONVERT.convertToMarkdown({ buffer: Buffer.from('%PDF-fake'), mime: 'application/pdf', title: 'x.pdf' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'conversion_unavailable');
  config.brainMarkitdownCmd = savedCmd;
});
