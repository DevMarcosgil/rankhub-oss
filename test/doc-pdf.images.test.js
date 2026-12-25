// doc-pdf image groups: real photos embed as thumbnails; broken bytes are skipped, never fatal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { docPdf } from '../src/engines/doc-pdf.js';

const hallJpg = fs.readFileSync(new URL('../src/facility/assets/beattyville-hall.jpg', import.meta.url));
const baseDoc = (imageGroups) => ({
  brand: { name: 'Test', color: '#33507e' },
  title: 'Project sheet',
  generatedAt: '2026-12-09T00:00:00Z',
  sections: [{ title: 'Photos', kpis: [], tables: [], imageGroups }],
});

test('a doc with a real JPEG photo produces a larger PDF than the same doc without', async () => {
  const withImg = await docPdf(baseDoc([{ images: [{ bytes: hallJpg, mime: 'image/jpeg', caption: 'Hall at night' }] }]));
  const without = await docPdf(baseDoc([]));
  assert.ok(withImg.subarray(0, 4).toString() === '%PDF');
  assert.ok(withImg.length > without.length + 1000, `expected embedded image bytes (${withImg.length} vs ${without.length})`);
});

test('corrupt image bytes are skipped and the PDF still renders', async () => {
  const buf = await docPdf(baseDoc([{ images: [{ bytes: Buffer.from('not an image at all'), mime: 'image/jpeg', caption: 'broken' }] }]));
  assert.ok(buf.subarray(0, 4).toString() === '%PDF');
});

test('a section with no imageGroups renders exactly as before', async () => {
  const buf = await docPdf({ brand: { name: 'Test', color: '#33507e' }, title: 'Plain', generatedAt: '2026-12-09T00:00:00Z', sections: [{ title: 'S', kpis: [], tables: [] }] });
  assert.ok(buf.subarray(0, 4).toString() === '%PDF');
});
