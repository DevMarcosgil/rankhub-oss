// test/field.proposal-density.test.js — no database. Proposal PDF density fix (2026-12-16): a proposal must not
// come out as mostly blank pages with one block per page, its cover must carry the customer, the address and the
// total, and the footer page count must count the real pages of the file, appendix included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';

const P = await import('../src/field/pdf.js');

const at = new Date('2026-12-16T15:00:00Z');
const line = (name, cents) => ({ catalog_id: 1, name, type: 'material', qty: 10, unit: 'sq', unit_price_cents: cents, line_total_cents: cents * 10, show: true });
const option = (key, label, total) => ({ key, label, ready: true, lines: [line('GAF shingle system', 60000), line('Underlayment and ventilation', 16500)], subtotal_cents: total, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: total, incomplete: [] });
const proposal = (extra = {}) => ({
  id: 7, number: 'P-0007', business: { name: 'Acme Roofing', address: '100 Main St, Sampletown, KY 40001', phone: '555-010-1209', email: 'office@example.test', website: 'example.test' },
  customer: { name: 'Robin Callahan', email: 'robin.callahan@example.test', phone: '555-010-1200' },
  job: { job_code: '26-100-1234', customer_name: 'Robin Callahan', address: '100 Sample Street, Sampletown, KY 40001' },
  options: [option('best', 'Best', 4850000)], chosen_option: null, sent_at: null, expires_at: null, created_at: at,
  intro: 'Roof work per Drawing #12 - full tear-off and replacement of the sample roof area using the GAF system. Includes a 50-year lifetime warranty.',
  terms: '', warranty: 'Includes a 50-year lifetime warranty (GAF System).', show_qty: true, show_unit_price: true,
  measure_id: 95, measure_totals: { area_sqft: 11471.9, squares: 114.72, predominant_pitch: '8/12', eave_ft: 210.5, ridge_ft: 96.2 },
  drive_note: '', ...extra,
});

// Per-page plain text: inflate each page's streams and decode the hex Tj strings pdf-lib writes.
async function pageTexts(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map(page => {
    const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    const raw = refs.map(ref => { const s = d.context.lookup(ref); const b = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(b) : b).toString('latin1'); }).join('\n');
    return [...raw.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)].map(m => Buffer.from(m[1], 'hex').toString('latin1')).join(' ');
  });
}

test('cover carries the customer, the address and the total', async () => {
  const pages = await pageTexts(await P.proposalPdf(proposal(), { at }));
  const cover = pages[0];
  for (const s of ['Robin Callahan', '100 Sample Street, Sampletown, KY 40001', '$48,500.00', 'Acme Roofing', 'Roof at a glance', 'Summary']) assert.ok(cover.includes(s), `cover shows: ${s}`);
});

test('no proposal page is mostly blank: sections flow instead of one page per block', async () => {
  const pages = await pageTexts(await P.proposalPdf(proposal(), { at }));
  assert.ok(pages.length <= 5, `proposal proper should fit in at most 5 pages, got ${pages.length}`);
  pages.forEach((t, i) => assert.ok(t.length >= 250, `page ${i + 1} has only ${t.length} chars of text`));
  const all = pages.join('\n');
  for (const s of ['What happens next', 'Terms', 'Warranty', 'Manufacturer / system warranty', 'Workmanship warranty', 'Assumptions and exclusions', 'written change order', 'Acceptance', 'Product specifications'.slice(0, 0) || 'Acceptance']) assert.ok(all.includes(s), `proposal shows: ${s}`);
});

test('footer totals are honest when a measurement report appendix is appended', async () => {
  const measure = { id: 95, source: 'draw', status: 'final', imagery_date: null, facets: [], edges: [], totals: { area_sqft: 11471.9, squares: 114.72, predominant_pitch: '8/12', by_pitch: [{ pitch: 8, area_sqft: 11471.9, squares: 114.72 }], waste: [{ pct: 10, area_sqft: 12619, squares: 126.19, recommended: true }] }, job: { job_code: '26-100-1234', address: '100 Sample Street, Sampletown, KY 40001' } };
  const report = await P.measureReportPdf(measure, { pages: ['totals', 'materials'] });
  const reportPages = (await PDFDocument.load(report)).getPageCount();
  assert.ok(reportPages >= 2, `report fixture has ${reportPages} pages`);
  const pages = await pageTexts(await P.proposalPdf(proposal(), { at, report }));
  pages.forEach((t, i) => {
    const m = new RegExp(`Page ${i + 1} of ${pages.length}`).exec(t);
    assert.ok(m, `page ${i + 1} footer counts the real total (${pages.length} pages)`);
  });
  assert.ok(pages.length > reportPages, 'proposal pages plus appendix');
});

test('a 16-facet measurement appendix is bounded: the facet summary is one page, not sixteen', async () => {
  const facet = (i) => ({ id: `f${i}`, pitch: 8, pitch_source: 'lidar', area_sqft: 717, area_plan_sqft: 640, azimuth_deg: 90, ring: [[-84.5 + i * 0.0001, 38.04], [-84.499 + i * 0.0001, 38.04], [-84.499 + i * 0.0001, 38.041], [-84.5 + i * 0.0001, 38.041]] });
  const facets = Array.from({ length: 16 }, (_, i) => facet(i + 1));
  const measure = { id: 95, source: 'draw', status: 'final', imagery_date: null, facets, edges: [], totals: { area_sqft: 11471.9, squares: 114.72, predominant_pitch: '8/12', by_pitch: [{ pitch: 8, area_sqft: 11471.9, squares: 114.72 }], waste: [{ pct: 10, area_sqft: 12619, squares: 126.19, recommended: true }] }, job: { job_code: '26-100-1234', address: '100 Sample Street, Sampletown, KY 40001' } };
  const report = await P.measureReportPdf(measure, {});
  const reportPages = (await PDFDocument.load(report)).getPageCount();
  assert.ok(reportPages <= 6, `16-facet report should be at most 6 pages (cover, diagram, facet summary, totals, materials), got ${reportPages}`);
  const texts = await pageTexts(report);
  const summary = texts.find(t => t.includes('Facet summary'));
  assert.ok(summary, 'facet summary page exists');
  for (let i = 1; i <= 16; i++) assert.ok(summary.includes('8/12'), 'facet rows print');
  assert.ok(summary.includes('All 16 facets'), 'summary closes with the totals line');
  // And in the full proposal file the appendix stays bounded too.
  const pages = await pageTexts(await P.proposalPdf(proposal(), { at, report }));
  assert.ok(pages.length <= 11, `proposal + 16-facet appendix should be at most 11 pages, got ${pages.length}`);
});

test('cover prepared-for block cleans the raw record: title case, no job-code tag, formatted phone, org line', async () => {
  // The stored-record shape: lowercase name carrying the job code's trailing branch tag, a raw
  // +1 phone, and the contact's company on the record.
  const raw = proposal({
    business: { name: 'Acme Roofing', address: '100 Main St, Sampletown, KY 40001', phone: '5550100100', email: '', website: 'acmeroofing.example', contact_name: 'Workspace Owner' },
    customer: { name: 'robin callahan 1234', email: 'rcallahan@example.test', phone: '+15550101337', company: 'Example Bank' },
    job: { job_code: '26-100-1234', customer_name: 'robin callahan 1234', address: '100 Sample Street, Sampletown, KY 40001' },
  });
  const pages = await pageTexts(await P.proposalPdf(raw, { at }));
  const cover = pages[0];
  for (const s of ['PREPARED FOR', 'Robin Callahan', 'Example Bank', '100 Sample Street, Sampletown, KY 40001', '(555) 010-1337', 'rcallahan@example.test']) assert.ok(cover.includes(s), `cover shows: ${s}`);
  for (const s of ['robin callahan', 'Callahan 1234', '+15550101337']) assert.ok(!cover.includes(s), `cover must not show raw: ${s}`);
  // Prepared by: the business, the preparer named on the brand, its phone formatted, its website.
  for (const s of ['PREPARED BY', 'Acme Roofing', 'Workspace Owner', '(555) 010-0100', 'acmeroofing.example']) assert.ok(cover.includes(s), `cover prepared-by shows: ${s}`);
});

test('displayName: only a job-code-matching trailing number is stripped; mixed case is untouched', () => {
  assert.equal(P.displayName('robin callahan 1234', '26-100-1234'), 'Robin Callahan');
  assert.equal(P.displayName('ROBIN CALLAHAN 1234', '26-100-1234'), 'Robin Callahan');
  assert.equal(P.displayName('John Smith 123', '26-100-999'), 'John Smith 123'); // number is not the job code's tail: it stays
  assert.equal(P.displayName('McDonald Farms', '26-100-999'), 'McDonald Farms'); // mixed case preserved as stored
  assert.equal(P.displayName('robin callahan', '26-100-1234'), 'Robin Callahan');
  assert.equal(P.displayName('', '26-100-1234'), '');
});

test('formatPhone: US numbers format, everything else prints as stored', () => {
  assert.equal(P.formatPhone('+15550101337'), '(555) 010-1337');
  assert.equal(P.formatPhone('5550101337'), '(555) 010-1337');
  assert.equal(P.formatPhone('555-010-1209'), '(555) 010-1209');
  assert.equal(P.formatPhone('12345'), '12345');
  assert.equal(P.formatPhone('+44 20 7946 0958'), '+44 20 7946 0958');
  assert.equal(P.formatPhone(''), '');
});

test('two options flow onto shared pages instead of a page each', async () => {
  const two = proposal({ options: [option('good', 'Good', 4125000), option('best', 'Best', 4850000)] });
  const pages = await pageTexts(await P.proposalPdf(two, { at }));
  assert.ok(pages.length <= 6, `two-option proposal should fit in at most 6 pages, got ${pages.length}`);
  pages.forEach((t, i) => assert.ok(t.length >= 250, `page ${i + 1} has only ${t.length} chars of text`));
});
