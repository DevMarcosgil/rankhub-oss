// test/roofr-l5.files.render.test.js - Roofr L5 RX-w3-27, no database: an attached PDF is a section of the proposal, and the proposal PDF puts its
// pages where the section sits. Pages are told apart by size: the proposal's own pages are letter size, the attachments are 200x200 (A) and
// 300x300 (B), the measurement report is 400x400 (R).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from '@cantoo/pdf-lib';
import { proposalPdf } from '../src/field/pdf.js';
import { resolveSections, defaultSections, moveSection, setVisible, withPdfSection, addSection } from '../src/field/proposal-sections.js';

const at = new Date('2026-10-05T15:00:00Z');
const line = (name, cents) => ({ catalog_id: 1, name, type: 'material', qty: 10, unit: 'sq', unit_price_cents: cents, line_total_cents: cents * 10, show: true });
const option = (key, label) => ({ key, label, ready: true, lines: [line('Shingles', 12000)], subtotal_cents: 150000, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 150000, cost_cents: 90000, incomplete: [] });
const proposal = (extra = {}) => ({
  id: 9, number: 'P-0009', business: { name: 'Example Roofing' }, customer: { name: 'Test Customer' }, job: { id: 3, job_code: '26-09-Test', customer_name: 'Test Customer', address: '1 Test Way' },
  options: [option('good', 'Good')], chosen_option: null, sent_at: at, expires_at: null, intro: 'Intro paragraph here.', terms: 'Terms paragraph here.', warranty: 'Warranty paragraph here.', show_qty: true, show_unit_price: false,
  drive_note: '', ...extra,
});
async function pdfOf(sizes) { const d = await PDFDocument.create(); for (const s of sizes) d.addPage([s, s]); return Buffer.from(await d.save()); }
const A = async (id = 11, extra = {}) => ({ id, filename: 'A.pdf', bytes: await pdfOf([200]), excluded: [], ...extra });
const B = async (id = 12, extra = {}) => ({ id, filename: 'B.pdf', bytes: await pdfOf([300]), excluded: [], ...extra });
const LABEL = { 200: 'A', 300: 'B', 400: 'R' };
async function order(view, opts = {}) {
  const d = await PDFDocument.load(await proposalPdf(view, { at, ...opts }));
  return d.getPages().map(p => LABEL[Math.round(p.getWidth())] || 'P').join('');
}
const report = () => pdfOf([400]);
// the default list with the PDF sections added the way addAttachment does
const withPdfs = (...atts) => atts.reduce((list, a) => withPdfSection(list, { attachment_id: a.id, name: a.filename }), defaultSections());
const place = (list, sid, before) => { // move the section `sid` up until it sits directly above the section `before`
  let l = list; const idx = () => l.findIndex(s => s.id === sid); const target = () => l.findIndex(s => s.id === before);
  while (idx() > target()) l = moveSection(l, sid, 'up');
  return l;
};

test('RX-w3-27 a proposal with no PDF section builds exactly as before: the attachments follow the report, in the order they were attached', async () => {
  const a = await A(); const b = await B();
  assert.equal(await order(proposal(), { attachments: [a, b], report: await report() }), 'PPPRAB');
  assert.equal(await order(proposal({ sections: defaultSections() }), { attachments: [a, b], report: await report() }), 'PPPRAB', 'a stored default list with no PDF sections is the same');
  assert.equal(await order(proposal(), { attachments: [a, b] }), 'PPPAB', 'no report');
  assert.equal(await order(proposal(), {}), 'PPP', 'no attachments');
});

test('RX-w3-27 a new PDF section starts at the end of the list, so the file is still last; moving it up places its pages', async () => {
  const a = await A();
  const rep = await report();
  const list = withPdfs(a);
  assert.equal(list.at(-1).type, 'pdf'); assert.equal(list.at(-1).attachment_id, 11);
  assert.equal(await order(proposal({ sections: list }), { attachments: [a], report: rep }), 'PPPRA', 'default position: after the report');
  // above the report (and below the estimate and photos): before the report
  assert.equal(await order(proposal({ sections: place(list, 'pdf11', 'report') }), { attachments: [a], report: rep }), 'PPPAR');
  // directly after the Estimate: right after the options
  assert.equal(await order(proposal({ sections: place(list, 'pdf11', 'photos') }), { attachments: [a], report: rep }), 'PPAPR');
  // above the Estimate: after the cover page, before the options
  assert.equal(await order(proposal({ sections: place(list, 'pdf11', 'estimate') }), { attachments: [a], report: rep }), 'PAPPR');
  // above the Introduction too: still after the cover page group (the cover and introduction share the first page)
  assert.equal(await order(proposal({ sections: place(list, 'pdf11', 'intro') }), { attachments: [a], report: rep }), 'PAPPR');
  // Terms and Warranty sit below the Report in the default list, so a PDF above Terms is still below the report
  assert.equal(await order(proposal({ sections: place(list, 'pdf11', 'terms') }), { attachments: [a], report: rep }), 'PPPRA');
});

test('RX-w3-27 after a text section that follows the Estimate: after that text page, before Terms', async () => {
  const a = await A();
  let list = addSection(defaultSections(), { type: 'text', name: 'Notes', content: 'Notes after the estimate.' }); // appended at the end
  list = place(list, 't1', 'photos'); // the text sits straight after the Estimate
  list = withPdfSection(list, { attachment_id: a.id, name: a.filename });
  // text moved above photos; the PDF is at the end, so slot end. Move it above photos as well: text, then pdf.
  list = place(list, 'pdf11', 'photos');
  const idxText = list.findIndex(s => s.id === 't1'); const idxPdf = list.findIndex(s => s.id === 'pdf11');
  assert.ok(idxPdf === idxText + 1, 'the PDF follows the text');
  // pages: P (cover+intro), P (option), P (the text), P (terms and warranty)  -> the PDF after the text page
  assert.equal(await order(proposal({ sections: list }), { attachments: [a], report: await report() }), 'PPPAPR');
});

test('RX-w3-27 two PDFs follow the list order, not the order they were attached; a hidden PDF section leaves its file out', async () => {
  const a = await A(); const b = await B();
  const rep = await report();
  const both = withPdfs(a, b);
  assert.equal(await order(proposal({ sections: both }), { attachments: [a, b], report: rep }), 'PPPRAB');
  const swapped = place(both, 'pdf12', 'pdf11'); // B above A
  assert.equal(await order(proposal({ sections: swapped }), { attachments: [a, b], report: rep }), 'PPPRBA');
  const split = place(place(both, 'pdf12', 'estimate'), 'pdf11', 'report'); // B in front, A before the report
  assert.equal(await order(proposal({ sections: split }), { attachments: [a, b], report: rep }), 'PBPPAR');
  const hidden = setVisible(both, 'pdf11', false);
  assert.equal(await order(proposal({ sections: hidden }), { attachments: [a, b], report: rep }), 'PPPRB', 'A is hidden');
});

test('RX-w3-27 a file attached before sections existed still goes last, after a file that has a section; hidden pages of a file stay out', async () => {
  const a = await A(); const b = await B(13, { bytes: await pdfOf([300, 300, 300]), excluded: [2] });
  const rep = await report();
  const onlyA = withPdfs(a); // B has no section
  assert.equal(await order(proposal({ sections: place(onlyA, 'pdf11', 'estimate') }), { attachments: [b, a], report: rep }), 'PAPPRBB', 'A at the front, B (2 of 3 pages) last');
});

test('RX-w3-27 the section rules: a PDF section is made by attaching, cannot be added or removed by hand, and a stored list survives resolving', () => {
  const list = withPdfs({ id: 11, filename: 'Spec sheet.PDF' });
  assert.deepEqual(list.at(-1), { id: 'pdf11', type: 'pdf', name: 'Spec sheet', visible: true, attachment_id: 11 }, 'the name loses .pdf');
  assert.equal(withPdfSection(list, { attachment_id: 11, name: 'again' }).length, list.length, 'one section per file');
  assert.equal(withPdfSection(list, { attachment_id: 'x' }).length, list.length);
  assert.throws(() => addSection(defaultSections(), { type: 'pdf' }), /Section type must be one of/);
  assert.equal(resolveSections(JSON.stringify(list)).at(-1).attachment_id, 11, 'a stored list round-trips');
  const messy = resolveSections([{ id: 'x', type: 'pdf' }, { id: 'y', type: 'pdf', attachment_id: 0 }, { id: 'pdf5', type: 'pdf', attachment_id: 5, visible: false }, { id: 'dup', type: 'pdf', attachment_id: 5 }]);
  assert.deepEqual(messy.filter(s => s.type === 'pdf').map(s => [s.attachment_id, s.visible]), [[5, false]], 'no file id, a bad id or a repeat is dropped');
  assert.equal(resolveSections(null).some(s => s.type === 'pdf'), false);
});
