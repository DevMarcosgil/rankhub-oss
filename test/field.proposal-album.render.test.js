// test/field.proposal-album.render.test.js — Roofr L3 (RX-w8-08 / RX-w3-26 photo album layouts), no database.
// The proposal PDF with 1, 2, 4 and 6 images per page (the page count follows the layout), the classic layout untouched, and the
// customer page with the album. Pure: no database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import path from 'node:path';
import fs from 'node:fs';
import ejs from 'ejs';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const { proposalPdf, ALBUM_GRID } = await import('../src/field/pdf.js');
const S = await import('../src/field/proposal-sections.js');
const { groupBySection } = await import('../src/field/templates.js');

const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
async function pageTexts(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map(page => {
    const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map(ref => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
  });
}
const pagesOf = async (buf) => (await PDFDocument.load(buf)).getPageCount();
const at = new Date('2026-11-01T15:00:00Z');
const lines = [{ catalog_id: 1, name: 'Shingles', type: 'material', qty: 10, unit: 'sq', unit_price_cents: 12345, line_total_cents: 123450, section: 'Roof', show: true }];
const option = (extra = {}) => ({ key: 'good', label: 'Good', ready: true, lines, section_groups: groupBySection(lines), subtotal_cents: 123450, adjustment_cents: 0, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 123450, upgrades: [], ...extra });
const withLayout = (n) => S.applyOp(S.defaultSections(), { op: 'layout', section_id: 'photos', per_page: String(n) });
const proposal = (extra = {}) => ({
  id: 9, number: 'P-0009', status: 'sent', can_sign: false, expired: false, business: { name: 'Example Roofing' }, customer: { name: 'Pat Example' },
  job: { id: 3, job_code: 'J-1', customer_name: 'Pat Example', address: '1 Test Way' }, options: [option()], chosen_option: null, sent_at: at, expires_at: null,
  intro: '', terms: '', warranty: '', show_qty: true, show_unit_price: true, photo_ids: [], photos: [], attachments: [], change_orders: [], signatures: [],
  sections: S.defaultSections(), cover_layout: null, public_token: 'a'.repeat(32), drive_note: '', ...extra,
});
const page = (p) => ejs.renderFile(path.resolve('views/public/proposal.ejs'), { p, error: null, branding: null, title: 'Proposal', asset: (x) => x }, { views: [path.resolve('views')] });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
const photo = (caption = '', extra = {}) => ({ buffer: png, mime: 'image/png', caption, ...extra });
const seven = [photo(), ...Array.from({ length: 6 }, (_, i) => photo(`Slope ${i + 1}`))]; // the cover and six more

test('RX-w8-08 PDF: the grid is 1x1, 1x2, 2x2 and 2x3 for 1, 2, 4 and 6 images a page', () => {
  assert.deepEqual(ALBUM_GRID, { 1: [1, 1], 2: [1, 2], 4: [2, 2], 6: [2, 3] });
});

test('RX-w8-08 PDF: six album images take 6, 3, 2 and 1 Photos pages at 1, 2, 4 and 6 per page', async () => {
  const base = await pagesOf(await proposalPdf(proposal({ photo_ids: [1, 2, 3, 4, 5, 6, 7], sections: withLayout(6) }), { at, photos: seven.slice(0, 1) }));
  const got = {};
  for (const n of [1, 2, 4, 6]) got[n] = (await pagesOf(await proposalPdf(proposal({ photo_ids: [1, 2, 3, 4, 5, 6, 7], sections: withLayout(n) }), { at, photos: seven }))) - base;
  assert.deepEqual(got, { 1: 6, 2: 3, 4: 2, 6: 1 }, 'the page count follows the layout');
  const seventh = await pagesOf(await proposalPdf(proposal({ photo_ids: [1, 2, 3, 4, 5, 6, 7], sections: withLayout(4) }), { at, photos: [...seven, photo('Gutter')] }));
  assert.equal(seventh - base, 2, 'seven images at 4 a page: the last page holds three');
});

test('RX-w8-08 PDF: every image is drawn on its page, with its caption; markup is named; a bad image leaves its cell empty', async () => {
  const photos = [photo(), photo('Ridge flashing, west side'), photo('', { marked_up: true }), photo('Chimney', { marked_up: true }), { buffer: Buffer.from('junk'), mime: 'image/jpeg', caption: 'Broken' }];
  const buf = await proposalPdf(proposal({ photo_ids: [1, 2, 3, 4, 5], sections: withLayout(4) }), { at, photos });
  const text = (await pageTexts(buf)).join('\n');
  assert.ok(text.includes(hex('Photo 2: Ridge flashing, west side')));
  assert.ok(text.includes(hex('Photo 3 (with markup)')));
  assert.ok(text.includes(hex('Photo 4 (with markup): Chimney')));
  assert.ok(!text.includes(hex('Photo 5: Broken')), 'a cell with an unreadable image draws nothing');
  const d = await PDFDocument.load(buf);
  const images = d.getPages().reduce((n, pg) => { const xo = pg.node.Resources()?.lookup(PDFName.of('XObject')); return n + (xo ? xo.keys().length : 0); }, 0);
  assert.ok(images >= 4, 'the cover and the three readable album images are drawn');
  assert.ok(text.includes(hex('Photos')), 'Photos heading');
});

test('RX-w8-08 PDF: a long album continues on the next page under "Photos (continued)"', async () => {
  const text = (await pageTexts(await proposalPdf(proposal({ photo_ids: [1, 2, 3, 4, 5, 6, 7], sections: withLayout(2) }), { at, photos: seven }))).join('\n');
  assert.ok(text.includes(hex('Photos (continued)')));
});

test('RX-w8-08 PDF: a proposal without a layout keeps the classic Photos pages (one extra page for two photos, as before)', async () => {
  const none = await pagesOf(await proposalPdf(proposal({ photo_ids: [4] }), { at, photos: [photo()] }));
  const two = await proposalPdf(proposal({ photo_ids: [4, 5] }), { at, photos: [photo(), photo('North')] });
  assert.equal(await pagesOf(two) - none, 1);
  const text = (await pageTexts(two)).join('\n');
  assert.ok(text.includes(hex('Photo 2: North')));
  assert.ok(!text.includes(hex('Photos (continued)')));
  const a = await proposalPdf(proposal({ photo_ids: [4, 5] }), { at, photos: [photo(), photo('North')] });
  assert.equal(Buffer.compare(Buffer.from(a), Buffer.from(two)), 0, 'the same input is the same bytes');
  assert.ok(!Buffer.from(two).toString('latin1').includes('Helvetica-Oblique'), 'no extra font in a proposal without rich text');
});

test('RX-w8-08 PDF: Photos hidden or removed draws no album', async () => {
  const hidden = S.applyOp(withLayout(4), { op: 'hide', section_id: 'photos' });
  const base = await pagesOf(await proposalPdf(proposal({ photo_ids: [1] }), { at, photos: seven.slice(0, 1) }));
  assert.equal(await pagesOf(await proposalPdf(proposal({ photo_ids: [1, 2, 3, 4, 5, 6, 7], sections: hidden }), { at, photos: seven })), base);
});

test('RX-w8-08 page: a layout shows the images per page (5 images at 4 a page = two groups), marked-up named, source from the link', async () => {
  const items = Array.from({ length: 5 }, (_, i) => ({ n: i + 1, caption: i === 1 ? 'Valley' : '', marked_up: i === 2, src: `/p/${'a'.repeat(32)}/photo/${i + 1}` }));
  const html = await page(proposal({ photo_ids: [1, 2, 3, 4, 5], photos: [{ id: 1, caption: 'x' }], sections: withLayout(4), album: { per_page: 4, items } }));
  assert.equal((html.match(/class="album album-4"/g) || []).length, 2);
  assert.equal((html.match(/<figure>/g) || []).length, 5);
  assert.ok(html.includes(`<img src="/p/${'a'.repeat(32)}/photo/1" alt="Photo 1"`));
  assert.match(html, /<figcaption>Valley<\/figcaption>/);
  assert.match(html, /<figcaption>\(with markup\)<\/figcaption>/);
  assert.ok(!html.includes('Photos are included in the PDF.'), 'the caption list is for the classic layout');
  for (const n of [1, 2, 6]) assert.match(await page(proposal({ photo_ids: [1], sections: withLayout(n), album: { per_page: n, items: items.slice(0, 1) } })), new RegExp(`class="album album-${n}"`));
});

test('RX-w8-08 page: no layout keeps the caption list; a hidden Photos section shows nothing', async () => {
  const classic = await page(proposal({ photo_ids: [4], photos: [{ id: 4, caption: 'North slope', stage: 'before' }], album: null }));
  assert.ok(classic.includes('North slope (before)') && classic.includes('Photos are included in the PDF.') && !classic.includes('<figure>'));
  const items = [{ n: 1, caption: 'x', marked_up: false, src: '/p/x/photo/1' }];
  const off = await page(proposal({ photo_ids: [1], sections: S.applyOp(withLayout(4), { op: 'hide', section_id: 'photos' }), album: { per_page: 4, items } }));
  assert.ok(!off.includes('<figure>') && !off.includes('Photos are included'));
});

test('RX-w8-08 page: an image caption is escaped', async () => {
  const items = [{ n: 1, caption: '"><script>alert(1)</script>', marked_up: false, src: '/p/x/photo/1' }];
  const html = await page(proposal({ photo_ids: [1], sections: withLayout(1), album: { per_page: 1, items } }));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});

test('builder: the layout choice, the upload and the public photo path are wired', () => {
  const lay = fs.readFileSync('views/partials/field-layout-editor.ejs', 'utf8');
  assert.ok(lay.includes('name="per_page"') && lay.includes('value="layout"'), 'images per page select');
  const builder = fs.readFileSync('views/tools/field-proposal.ejs', 'utf8');
  assert.ok(builder.includes('data-rp-upload') && builder.includes('field-proposal-photos.js'));
  const js = fs.readFileSync('public/field-proposal-photos.js', 'utf8');
  assert.ok(js.includes('/api/v1/field/photos/upload') && js.includes("name = 'photo_ids'") && !js.includes('innerHTML'), 'goes through the job photo upload; builds nodes, not HTML');
  const sec = fs.readFileSync('src/security.js', 'utf8');
  assert.ok(sec.includes('photo\\/\\d{1,2}'), 'the album image path is public like the PDF paths');
  const routes = fs.readFileSync('src/routes/proposals.js', 'utf8');
  assert.ok(routes.includes("'/p/:token/photo/:n'") && routes.includes("'/field/proposal/:id/photo/:n'"));
});
