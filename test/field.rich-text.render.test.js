// test/field.rich-text.render.test.js — Roofr L3 (RX-w3-24 safe rich text), no database.
// Rich text drawn in the PDF (bold, italic, list, table, link as text and address, hostile text stays text) and shown on the customer page
// as safe HTML. Pure: no database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import path from 'node:path';
import fs from 'node:fs';
import ejs from 'ejs';
import { PDFDocument, PDFArray, PDFName, PDFDict } from '@cantoo/pdf-lib';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const { proposalPdf, ALBUM_GRID } = await import('../src/field/pdf.js');
const S = await import('../src/field/proposal-sections.js');
const R = await import('../src/field/rich-text.js');
const { groupBySection } = await import('../src/field/templates.js');

const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
async function pageTexts(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map(page => {
    const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map(ref => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
  });
}
// Any dictionary key that makes a PDF do something: script, link, launch, open action, additional actions.
async function actionKeys(buf) {
  const d = await PDFDocument.load(buf); const found = [];
  for (const [, obj] of d.context.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFDict ? obj : obj && obj.dict instanceof PDFDict ? obj.dict : null;
    if (!dict) continue;
    for (const k of dict.keys()) if (['/JS', '/JavaScript', '/URI', '/A', '/AA', '/OpenAction', '/Launch', '/Annots'].includes(String(k))) found.push(String(k));
  }
  return found;
}
const pagesOf = async (buf) => (await PDFDocument.load(buf)).getPageCount();
const at = new Date('2026-11-01T15:00:00Z');
const lines = [{ catalog_id: 1, name: 'Shingles', type: 'material', qty: 10, unit: 'sq', unit_price_cents: 12345, line_total_cents: 123450, section: 'Roof', show: true }];
const option = (extra = {}) => ({ key: 'good', label: 'Good', ready: true, lines, section_groups: groupBySection(lines), subtotal_cents: 123450, adjustment_cents: 0, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 123450, upgrades: [], ...extra });
const withLayout = (n) => S.applyOp(S.defaultSections(), { op: 'layout', section_id: 'photos', per_page: String(n) });
const withText = (content, format) => S.applyOp(S.defaultSections(), { op: 'add', type: 'text', name: 'Notes', content, text_format: format });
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

test('RX-w3-24 PDF: rich text draws bold, italic, a list, a table and a link as text and address; plain sections are as before', async () => {
  const content = '**Total due** now and *please read*\n\n- first item\n- second item\n\n1. step one\n\n| Item | Cost |\n| --- | --- |\n| Shingles | 10 |\n\nVisit [our site](https://example.com/pay) today\n\n{large}Big heading{/large}\n\n{color:red}Warning{/color}';
  const buf = await proposalPdf(proposal({ sections: withText(content, 'rich') }), { at });
  const text = (await pageTexts(buf)).join('\n');
  for (const s of ['Total due', 'please read', 'first item', 'second item', 'step one', 'Item', 'Cost', 'Shingles', 'our site', ' (https://example.com/pay)', 'Big heading', 'Warning']) assert.ok(text.includes(hex(s)), `drawn: ${s}`);
  assert.ok(!text.includes(hex('**Total due**')), 'the markers are not printed');
  const raw = Buffer.from(buf).toString('latin1');
  assert.ok(raw.includes('Helvetica-Oblique') && raw.includes('Helvetica-BoldOblique'), 'the italic faces are embedded');
  assert.deepEqual(await actionKeys(buf), await actionKeys(await proposalPdf(proposal({ sections: withText('plain', undefined) }), { at })), 'the same keys as a proposal with a plain section: no action, link or script added by the rich text');
  const plain = (await pageTexts(await proposalPdf(proposal({ sections: withText('**Total due** now', undefined) }), { at }))).join('\n');
  assert.ok(plain.includes(hex('**Total due** now')), 'a plain section prints its text exactly as typed');
});

test('RX-w3-24 PDF: hostile text prints as text and never becomes a link or an action', async () => {
  const content = '<script>alert(1)</script> [x](javascript:alert(1)) [data](data:text/html;base64,PHNjcmlwdD4=) [y](https://evil.example.com/p?q=1)\n<img src=x onerror=alert(1)> **<b>x</b>** {large}{color:blue}**nest**{/color}{/large} **never closed';
  const buf = await proposalPdf(proposal({ sections: withText(content, 'rich') }), { at });
  const text = (await pageTexts(buf)).join('\n');
  assert.ok(text.includes(hex('<script>alert(1)</script>')));
  assert.ok(text.includes(hex('<img src=x onerror=alert(1)>')));
  assert.ok(text.includes(hex('(https://evil.example.com/p?q=1)')), 'an https link prints its address beside its label');
  assert.ok(!text.includes(hex('(data:text/html')), 'a data: link prints no address');
  assert.deepEqual(await actionKeys(buf), await actionKeys(await proposalPdf(proposal({ sections: withText('plain', undefined) }), { at })), 'the same keys as a proposal with a plain section: no action, link or script added by the rich text');
});

test('RX-w3-24 PDF: a long rich text runs over to more pages; a very long word and a tall table build (a section holds 8000 characters)', async () => {
  const long = Array.from({ length: 20 }, (_, i) => `Paragraph ${i} ${'lorem ipsum '.repeat(28)}`).join('\n\n');
  assert.ok(long.length < 8000 && long.length > 6500, 'inside the section limit');
  const base = await pagesOf(await proposalPdf(proposal({ sections: withText('short', undefined) }), { at }));
  const more = await pagesOf(await proposalPdf(proposal({ sections: withText(long, 'rich') }), { at }));
  assert.ok(more >= base + 1, 'the text runs over to another page');
  const table = ['| a | b | c |', '| --- | --- | --- |', ...Array.from({ length: 25 }, (_, i) => `| row ${i} | ${'wide cell '.repeat(8)} | z |`)].join('\n');
  const text = (await pageTexts(await proposalPdf(proposal({ sections: withText('x'.repeat(400) + '\n\n' + table, 'rich') }), { at }))).join('\n');
  assert.ok(text.includes(hex('row 24')), 'the last row of a tall table is drawn');
});

test('RX-w3-24 PDF: pills inside a rich section fill from the signers; a signer name typed with markup prints as typed', async () => {
  const sig = { png, name: '**Pat** [x](https://evil.example.com)', email: '', signed_at: '2026-11-01T15:00:00Z', hash: 'h'.repeat(64) };
  const v = proposal({ sections: withText('Accepted:\n{{customer_signature}}', 'rich'), status: 'signed' });
  const text = (await pageTexts(await proposalPdf(v, { at, signed: true, signature: sig }))).join('\n');
  assert.ok(text.includes(hex('Customer signature: **Pat** [x](https://evil.example.com)')), 'name as typed, not parsed');
  const blank = (await pageTexts(await proposalPdf(proposal({ sections: withText('Accepted:\n{{customer_signature}}', 'rich') }), { at }))).join('\n');
  assert.ok(blank.includes(hex('Customer signature: ______________')));
});

test('RX-w3-24 page: a rich section is shown as its safe HTML, a plain one as escaped text, hostile text stays text', async () => {
  const hostile = '<script>alert(1)</script> [x](javascript:alert(1)) <img src=x onerror=alert(1)>';
  const sections = R.withRichHtml(S.applyOp(S.applyOp(S.defaultSections(), { op: 'add', type: 'text', name: 'Rich', content: '**Warranty** is *lifetime*\n\n- one\n- two\n\n[Terms](https://example.com/t)\n\n' + hostile, text_format: 'rich' }), { op: 'add', type: 'text', name: 'Plain', content: '**not bold** <b>x</b>' }));
  const html = await page(proposal({ sections }));
  assert.match(html, /<strong>Warranty<\/strong> is <em>lifetime<\/em>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<a href="https:\/\/example\.com\/t" target="_blank" rel="noopener noreferrer nofollow">Terms<\/a>/);
  assert.ok(!html.includes('<script>alert(1)</script>') && !html.includes('<img src=x'), 'hostile text is not markup');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('href="javascript'), 'no javascript: link');
  assert.match(html, /<p class="terms">\*\*not bold\*\* &lt;b&gt;x&lt;\/b&gt;<\/p>/, 'a plain section is escaped text as before');
  const missing = await page(proposal({ sections: S.applyOp(S.defaultSections(), { op: 'add', type: 'text', name: 'Rich', content: '<script>alert(2)</script>', text_format: 'rich' }) }));
  assert.ok(!missing.includes('<script>alert(2)</script>'), 'a rich section that arrives without its HTML still shows escaped text');
});

test('builder: rich format with its toolbar is in the text editor', () => {
  const lay = fs.readFileSync('views/partials/field-layout-editor.ejs', 'utf8');
  assert.ok(lay.includes('name="text_format"') && lay.includes('field-rich-toolbar.ejs'), 'rich text format and toolbar');
  const bar = fs.readFileSync('views/partials/field-rich-toolbar.ejs', 'utf8');
  for (const k of ['data-md="**|**', 'data-md-line="- "', 'data-md-line="1. "', 'https://', 'data-md-size', 'data-md-color']) assert.ok(bar.includes(k), k);
});

test('selected family and emphasis appear in both the customer page and PDF', async () => {
  const sections = withText('{font:serif}**Serif**{/font} {font:mono}*Mono*{/font}', 'rich');
  const view = proposal({ sections });
  assert.match(await page(view), /rt-f-serif/);
  assert.match(await page(view), /rt-f-mono/);
  const pdf = await PDFDocument.load(await proposalPdf(view, {at}));
  const fonts = pdf.context.enumerateIndirectObjects().filter(([,o])=>o instanceof PDFDict).map(([,o])=>String(o.get(PDFName.of('BaseFont'))));
  assert.ok(fonts.includes('/Times-Bold')); assert.ok(fonts.includes('/Courier-Oblique'));
});
