// test/field.proposal-l3.render.test.js — Roofr lane L3, no database: the staff preview and the "Sign now" banner on the customer
// page, signature and initials pills and photo captions on the page and the PDF, the page-hide list of an attached PDF, and the
// builder's new controls. Pure: no database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import path from 'node:path';
import fs from 'node:fs';
import ejs from 'ejs';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const { proposalPdf } = await import('../src/field/pdf.js');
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
const at = new Date('2026-11-01T15:00:00Z');
const lines = [{ catalog_id: 1, name: 'Shingles', type: 'material', qty: 10, unit: 'sq', unit_price_cents: 12345, line_total_cents: 123450, section: 'Roof', show: true }];
const option = (extra = {}) => ({ key: 'good', label: 'Good', ready: true, lines, section_groups: groupBySection(lines), subtotal_cents: 123450, adjustment_cents: 0, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 123450, upgrades: [], ...extra });
const textSec = (content) => ({ id: 't1', type: 'text', name: 'Acceptance', visible: true, content });
const sections = (...extra) => [{ id: 'cover', type: 'cover', name: 'Cover', visible: true }, ...extra, { id: 'estimate', type: 'estimate', name: 'Estimate', visible: true }, { id: 'photos', type: 'photos', name: 'Photos', visible: true }];
const proposal = (extra = {}) => ({
  id: 9, number: 'P-0009', status: 'sent', can_sign: false, expired: false, business: { name: 'Example Roofing' }, customer: { name: 'Pat Example' },
  job: { id: 3, job_code: 'J-1', customer_name: 'Pat Example', address: '1 Test Way' }, options: [option()], chosen_option: null, sent_at: at, expires_at: null,
  intro: '', terms: '', warranty: '', show_qty: true, show_unit_price: true, photo_ids: [], photos: [], attachments: [], change_orders: [], signatures: [],
  sections: sections(), public_token: 'a'.repeat(32), drive_note: '', ...extra,
});
const page = (p) => ejs.renderFile(path.resolve('views/public/proposal.ejs'), { p, error: null, branding: null, title: 'Proposal', asset: (x) => x }, { views: [path.resolve('views')] });
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

test('RX-w8-30 preview of a draft: banner, Back to edit, Sign now, no customer links and no signing controls', async () => {
  const html = await page(proposal({ preview: true, status: 'draft', number: 'Draft', public_token: null, can_sign: false, back_url: '/field/proposal?project=1&id=9', sign_now_url: '/field/proposal/9/sign-now?project=1', has_report: true, attachments: [{ n: 1, filename: 'spec.pdf', pages: 2 }] }));
  assert.match(html, /Preview\.<\/strong> This is the page the customer sees/);
  assert.match(html, /href="\/field\/proposal\?project=1&(amp;)?id=9"[^>]*>Back to edit/);
  assert.match(html, /<form method="post" action="\/field\/proposal\/9\/sign-now\?project=1"><button class="btn" type="submit">Sign now<\/button>/);
  assert.match(html, /Draft preview/);
  assert.ok(!html.includes('/p/null') && !html.includes('/p//'), 'a draft has no customer link, so none is drawn');
  assert.ok(html.includes('spec.pdf') && !html.includes('attachments/1.pdf'), 'attachment named, not linked');
  assert.ok(!html.includes('signature_png') && !html.includes('Decline this proposal'), 'nothing to sign in a preview');
});

test('RX-w8-30 preview without edit permission has no Sign now button', async () => {
  const html = await page(proposal({ preview: true, back_url: '/field/proposal?project=1&id=9' }));
  assert.ok(html.includes('Back to edit') && !html.includes('Sign now'));
});

test('RX-w8-31 Sign now: the customer page opened on the staff device says so, offers the sign pad and the way back', async () => {
  const html = await page(proposal({ can_sign: true, sign_now: true, back_url: '/field/proposal?project=1&id=9', pdf_sha256: 'f'.repeat(64) }));
  assert.match(html, /Signing in person\.<\/strong> Hand this device to the customer/);
  assert.match(html, /Back to the proposal/);
  assert.ok(html.includes('signature_png'), 'the sign pad is there');
  const plain = await page(proposal({ can_sign: true, pdf_sha256: 'f'.repeat(64) }));
  assert.ok(!plain.includes('Signing in person'), 'the customer link alone shows no banner');
});

test('RX-w8-31 a proposal signed on the staff device says "in person"', async () => {
  const sig = { signer_name: 'Pat Example', signed_at: '2026-11-01T15:00:00Z' };
  const html = await page(proposal({ status: 'signed', signed_at: sig.signed_at, signed_in_person: true, chosen_option: 'good', signatures: [sig] }));
  assert.match(html, /Signed in person /);
  const remote = await page(proposal({ status: 'signed', signed_at: sig.signed_at, chosen_option: 'good', signatures: [sig] }));
  assert.ok(!remote.includes('in person'));
});

test('RX-w8-07 text section pills on the page: blank before signing, the signer name after', async () => {
  const content = 'I accept the scope.\n{{customer_signature}}\n{{customer_initials}}';
  const blank = await page(proposal({ sections: S.withPills(sections(textSec(content)), {}) }));
  assert.match(blank, /Customer signature: _{6,}/);
  assert.match(blank, /Customer initials: _{3,}/);
  const sig = { signer_name: 'Pat Example', signed_at: '2026-11-01T15:00:00Z' };
  const signed = await page(proposal({ status: 'signed', signatures: [sig], sections: S.withPills(sections(textSec(content)), S.signersFrom('', [sig], () => 'Nov 1, 2026')) }));
  assert.match(signed, /Customer signature: Pat Example, Nov 1, 2026/);
  assert.match(signed, /Customer initials: PE/);
});

test('RX-w8-08 photo captions typed for the proposal show on the page', async () => {
  const html = await page(proposal({ photo_ids: [4], photos: [{ id: 4, caption: 'North slope, hail hits', stage: 'before' }] }));
  assert.ok(html.includes('North slope, hail hits (before)'));
});

test('RX-w8-07 PDF: pills are blank before signing and carry the signer after', async () => {
  const v = proposal({ sections: sections(textSec('Sign here:\n{{customer_signature}}\n{{cosigner_initials}}')), cosigner: { name: 'Lee Example' }, cover_layout: null });
  const unsigned = (await pageTexts(await proposalPdf(v, { at }))).join('\n');
  assert.ok(unsigned.includes(hex('Customer signature: ______________')), 'blank signature line');
  assert.ok(unsigned.includes(hex('Co-signer initials: ____')));
  const sig = { png, name: 'Pat Example', email: '', signed_at: '2026-11-01T15:00:00Z', hash: 'h'.repeat(64) };
  const cosig = { png, name: 'Lee Example', email: '', signed_at: '2026-11-01T15:05:00Z', hash: 'h'.repeat(64) };
  const signed = (await pageTexts(await proposalPdf({ ...v, status: 'signed' }, { at, signed: true, signature: sig, cosignature: cosig }))).join('\n');
  assert.ok(signed.includes(hex('Customer signature: Pat Example, ')));
  assert.ok(signed.includes(hex('Co-signer initials: LE')));
});

test('RX-w8-08 PDF: the photo caption typed for the proposal prints under its photo', async () => {
  const v = proposal({ photo_ids: [4] });
  const photos = [{ buffer: png, mime: 'image/png', caption: '' }, { buffer: png, mime: 'image/png', caption: 'Ridge flashing, west side' }];
  const text = (await pageTexts(await proposalPdf(v, { at, photos }))).join('\n');
  assert.ok(text.includes(hex('Photo 2: Ridge flashing, west side')));
});

test('RX-w8-10 PDF: pages hidden on an attached PDF stay out of the proposal PDF', async () => {
  const mk = async (n) => { const d = await PDFDocument.create(); for (let i = 0; i < n; i++) d.addPage(); return Buffer.from(await d.save()); };
  const spec = await mk(3);
  const base = await PDFDocument.load(await proposalPdf(proposal(), { at }));
  const all = await PDFDocument.load(await proposalPdf(proposal(), { at, attachments: [{ filename: 'spec.pdf', bytes: spec }] }));
  const cut = await PDFDocument.load(await proposalPdf(proposal(), { at, attachments: [{ filename: 'spec.pdf', bytes: spec, excluded: [1, 3] }] }));
  assert.equal(all.getPageCount() - base.getPageCount(), 3);
  assert.equal(cut.getPageCount() - base.getPageCount(), 1);
});

test('builder: Preview, Sign now and the autosave hook are on the proposal page; pills and captions are in the editor', () => {
  const page = fs.readFileSync('views/tools/field-proposal.ejs', 'utf8');
  assert.ok(page.includes('/field/proposal/<%= p.id %>/preview?project='), 'preview link');
  assert.ok(page.includes('/field/proposal/<%= p.id %>/sign-now?project='), 'sign now form');
  assert.ok(page.includes('data-autosave="/field/proposal/<%= p.id %>/autosave?project='), 'autosave form');
  assert.ok(page.includes('name="caption__<%= ph.id %>"'), 'caption input per photo');
  assert.ok(page.includes('name="excluded_pages"'), 'hidden pages of an attached PDF');
  const lay = fs.readFileSync('views/partials/field-layout-editor.ejs', 'utf8');
  assert.ok(lay.includes('layout.pills'), 'signature and initials pills in the text editor');
  const js = fs.readFileSync('public/field-autosave.js', 'utf8');
  assert.ok(js.includes('Changes auto-saved') && js.includes('Not saved'));
});

test('RX-w3-14: the proposals page searches jobs on the server as you type and makes a new job inline', () => {
  const v = fs.readFileSync('views/tools/field-proposals.ejs', 'utf8');
  assert.ok(v.includes('id="job-filter"') && v.includes('id="job-pick"') && v.includes('id="job-new-btn"') && v.includes('field-proposal-job-picker.js'));
  const js = fs.readFileSync('public/field-proposal-job-picker.js', 'utf8');
  assert.ok(js.includes('job_search=') && js.includes('300') && js.includes('create-job') && js.includes('o.hidden'), 'debounced server search, local filter under 2 characters, inline create');
  ejs.compile(v, { filename: 'views/tools/field-proposals.ejs', views: [path.resolve('views')] });
});
