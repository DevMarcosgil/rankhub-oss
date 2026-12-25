// test/field.files-roofr.pure.test.js — lane F (2026-10-30): file manager sort, kind filter, bulk ids, preview list,
// and the select/preview partial plus the drop zone and bar script. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity } from '../src/i18n.js';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
const fr = await import('../src/field/files-rules.js');

const docs = [
  { id: 1, name: 'b-roof.pdf', mime: 'application/pdf', size_bytes: 500, created_at: '2026-10-01T10:00:00Z', download_url: '/field/documents/1/download', size_label: '500 B' },
  { id: 2, name: 'A-photo.jpg', mime: 'image/jpeg', size_bytes: 9000, created_at: '2026-10-03T10:00:00Z', download_url: '/field/documents/2/download', size_label: '9 KB' },
  { id: 3, name: 'c-notes.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size_bytes: 20, created_at: '2026-10-02T10:00:00Z', download_url: '/field/documents/3/download', size_label: '20 B' },
];

test('RX-w2-43 sort by name, size and date both ways; filter by kind', () => {
  assert.deepEqual(fr.sortDocs(docs, 'name', 'asc').map(d => d.id), [2, 1, 3], 'case-insensitive name order');
  assert.deepEqual(fr.sortDocs(docs, 'size', 'desc').map(d => d.id), [2, 1, 3]);
  assert.deepEqual(fr.sortDocs(docs, 'size', 'asc').map(d => d.id), [3, 1, 2]);
  assert.deepEqual(fr.sortDocs(docs).map(d => d.id), [2, 3, 1], 'default is newest first');
  assert.deepEqual(fr.sortDocs(docs, 'date', 'asc').map(d => d.id), [1, 3, 2]);
  assert.deepEqual(fr.sortDocs(docs, 'bogus', 'desc').map(d => d.id), [2, 3, 1], 'an unknown sort falls back to date');
  assert.deepEqual(fr.filterKind(docs, 'pdf').map(d => d.id), [1]);
  assert.deepEqual(fr.filterKind(docs, 'image').map(d => d.id), [2]);
  assert.deepEqual(fr.filterKind(docs, 'other').map(d => d.id), [3]);
  assert.equal(fr.filterKind(docs, '').length, 3);
});

test('RX-w2-41 bulk ids: arrays, comma lists, junk dropped, no repeats, capped', () => {
  assert.deepEqual(fr.parseIds(['3', '4', '3', 'x', '-1', '0', '2.5']), [3, 4]);
  assert.deepEqual(fr.parseIds('7, 8,9'), [7, 8, 9]);
  assert.deepEqual(fr.parseIds(undefined), []);
  assert.equal(fr.parseIds(Array.from({ length: 500 }, (_, i) => i + 1)).length, 200);
  assert.equal(fr.bulkSummary('Moved', [1, 2], []), 'Moved 2 files.');
  assert.equal(fr.bulkSummary('Removed', [1], []), 'Removed 1 file.');
  assert.match(fr.bulkSummary('Moved', [1], [{ reason: 'Folder not found' }, { reason: 'Folder not found' }]), /2 not changed: Folder not found$/);
});

test('RX-w2-38 preview list holds images and PDFs only, including a first-page thumbnail for PDFs', () => {
  const p = fr.previewItems(docs);
  assert.deepEqual(p.map(x => [x.id, x.kind, !!x.thumb]), [[1, 'pdf', true], [2, 'image', true]]);
  assert.equal(p[1].src, '/field/documents/2/download?inline=1');
  assert.equal(p[1].download, '/field/documents/2/download');
});

test('RX-w2-35 / 38 / 41 the partial renders select boxes, the bar, the dialog and escapes names; the script wires all three', async () => {
  const ejs = (await import('ejs')).default;
  const file = new URL('../views/partials/files-manager.ejs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const evil = { ...docs[0], name: '<script>alert(1)</script>.pdf' };
  const rows = [evil, docs[1]];
  const x = { documents: rows, previews: fr.previewItems(rows), folders: [{ id: 5, path: 'Insurance' }] };
  const html = await ejs.renderFile(file, { tr: identity, x, pid: 3, DE: true, asset: p => p });
  assert.match(html, /data-bulk-bar/); assert.match(html, /bulk-move-documents/); assert.match(html, /bulk-archive-documents/);
  assert.match(html, /name="document_ids"/); assert.match(html, /<dialog data-preview/); assert.match(html, /Unselect all/);
  assert.ok(!html.includes('<script>alert(1)</script>'), 'file names are escaped, also inside the JSON');
  assert.match(html, /\\u003cscript>alert/);
  const noEdit = await ejs.renderFile(file, { tr: identity, x, pid: 3, DE: false, asset: p => p });
  assert.ok(!/bulk-move-documents|data-doc-box/.test(noEdit), 'a role without documents.edit gets no selection controls');
  const js = readFileSync(new URL('../public/field-files.js', import.meta.url), 'utf8');
  for (const needle of ['data-dropzone', 'dragover', 'drop', 'data-bulk-bar', 'showModal', 'ArrowLeft']) assert.ok(js.includes(needle), needle);
  assert.doesNotThrow(() => new Script(js), 'the script parses');
});
