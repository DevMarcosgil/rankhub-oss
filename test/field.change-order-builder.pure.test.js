// test/field.change-order-builder.pure.test.js — Roofr RX-w3-19, no database: the change-order builder's money rules
// (src/field/change-order-calc.js), the typed-line parser (proposals.coLines), the PDF with sections and the markup of the
// builder partial and the public page. Fixtures that must fail are marked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identity } from '../src/i18n.js';
import fs from 'node:fs';
import zlib from 'node:zlib';
import ejs from 'ejs';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';
import * as calc from '../src/field/change-order-calc.js';

const { coLines, coTaxBp } = await import('../src/field/proposals.js');
const P = await import('../src/field/pdf.js');

test('line total: qty x unit price in cents, half away from zero, so a credit mirrors the added line', () => {
  assert.equal(calc.lineTotalCents(3, 15000), 45000);
  assert.equal(calc.lineTotalCents(1, -2600), -2600);
  assert.equal(calc.lineTotalCents(2.5, 5), 13, '12.5 cents rounds up');
  assert.equal(calc.lineTotalCents(2.5, -5), -13, 'a credit of the same size rounds the same way');
  assert.equal(calc.lineTotalCents(0.333, 100), 33);
  assert.equal(calc.lineTotalCents(100000, 99999999), 9999999900000, 'no float loss on a big line');
});

test('tax: taxable base x basis points, half away from zero, in cents', () => {
  assert.equal(calc.taxCents(10000, 700), 700);
  assert.equal(calc.taxCents(4999, 725), 362, '362.4275 rounds to 362');
  assert.equal(calc.taxCents(-4999, 725), -362, 'tax on a credit is a credit');
  assert.equal(calc.taxCents(0, 700), 0);
  assert.equal(calc.taxCents(5000, 0), 0);
});

test('totals: per-section subtotals, one tax on the taxable lines of every section, delta = subtotal + tax', () => {
  const sections = [{ id: 's1', name: 'Added work' }, { id: 's2', name: 'Removed work' }];
  const lines = [
    { id: 'l1', section: 's1', line_total_cents: 100000, taxable: true },
    { id: 'l2', section: 's1', line_total_cents: 25000 },
    { id: 'l3', section: 's2', line_total_cents: -40000, taxable: true },
  ];
  const t = calc.totalsOf({ sections, lines, tax_rate_bp: 600 });
  assert.equal(t.grouped, true);
  assert.deepEqual(t.sections.map(g => [g.id, g.subtotal_cents, g.taxable_cents]), [['s1', 125000, 100000], ['s2', -40000, -40000]]);
  assert.equal(t.subtotal_cents, 85000); assert.equal(t.taxable_cents, 60000);
  assert.equal(t.tax_cents, 3600, '6% of the 600.00 taxable base');
  assert.equal(t.delta_cents, 88600);
  // a line that points at a section that is gone sits in the first one; nothing is lost
  const orphan = calc.totalsOf({ sections, lines: [{ id: 'x', section: 's9', line_total_cents: 500 }] });
  assert.deepEqual(orphan.sections.map(g => g.subtotal_cents), [500, 0]);
});

test('an older change order (no sections, no tax) is one implicit section and totals exactly as before; fixture that must fail: a stored total is not recomputed from qty', () => {
  const lines = [{ description: 'Replace decking sheet', qty: 3, unit: 'each', unit_price_cents: 15000, line_total_cents: 45000 }, { description: 'Credit: ridge vent', qty: 1, unit: 'each', unit_price_cents: -2600, line_total_cents: -2600 }];
  const t = calc.totalsOf({ sections: null, lines, tax_rate_bp: 0 });
  assert.equal(t.grouped, false); assert.equal(t.sections.length, 1); assert.equal(t.sections[0].name, '');
  assert.deepEqual([t.subtotal_cents, t.tax_cents, t.delta_cents], [42400, 0, 42400]);
  const stale = calc.totalsOf({ lines: [{ qty: 99, unit_price_cents: 99, line_total_cents: 7 }] });
  assert.equal(stale.delta_cents, 7, 'the frozen total wins on a stored line');
  assert.equal(calc.totalsOf({ lines: [{ line_total_cents: 1000, taxable: true }], tax_rate_bp: 0 }).tax_cents, 0, 'no rate, no tax');
});

test('buildLine computes the total itself: a total sent in the request is ignored; a credit stays negative', () => {
  const l = calc.buildLine({ id: 'l1', section: 's1', description: 'Decking', qty: 2, unit: 'sheet', unit_price_cents: 6500, taxable: true, line_total_cents: 1, catalog_id: 7 });
  assert.equal(l.line_total_cents, 13000); assert.equal(l.taxable, true); assert.equal(l.catalog_id, 7); assert.equal(l.section, 's1');
  assert.equal(calc.buildLine({ id: 'l2', description: 'Credit', qty: 1, unit_price_cents: -500 }).line_total_cents, -500);
  assert.throws(() => calc.buildLine({ id: 'l3', description: 'x', qty: 1, unit_price_cents: 'nope' }), /Unit price/);
});

test('sections: ids, names, limits and the next id', () => {
  assert.equal(calc.normalizeSections(null), null); assert.equal(calc.normalizeSections([]), null);
  assert.deepEqual(calc.normalizeSections([{ id: 's1', name: '  Added   work ' }]), [{ id: 's1', name: 'Added work' }]);
  assert.throws(() => calc.normalizeSections([{ id: 's1', name: '' }]), /needs a name/);
  assert.throws(() => calc.normalizeSections([{ id: 's1', name: 'a' }, { id: 's1', name: 'b' }]), /repeated/);
  assert.throws(() => calc.normalizeSections([{ id: 'bad', name: 'a' }]), /missing or repeated/);
  assert.throws(() => calc.normalizeSections(Array.from({ length: calc.MAX_SECTIONS + 1 }, (_, i) => ({ id: `s${i + 1}`, name: 'n' }))), /up to/);
  assert.equal(calc.nextSectionId([{ id: 's1' }, { id: 's4' }]), 's5'); assert.equal(calc.nextSectionId(null), 's1');
  assert.equal(calc.nextLineId([{ id: 'l2' }, {}]), 'l3');
  assert.equal(calc.sectionName('<b>Roof</b>'), 'b Roof /b', 'angle brackets never survive');
  assert.deepEqual(calc.withLineIds([{ description: 'a' }, { id: 'l5', description: 'b' }, { description: 'c' }]).map(l => l.id), ['l6', 'l5', 'l7'], 'ids are filled in order after the highest existing one');
});

test('catalog unit price: the picker row price, or none (a cost is never a price)', () => {
  assert.equal(calc.catalogUnitPrice({ unit_price_cents: 18500 }), 18500);
  assert.equal(calc.catalogUnitPrice({ unit_price_cents: null, cost_cents: 9000 }), null);
  assert.equal(calc.catalogUnitPrice(null), null);
});

test('coLines: section, taxable and catalog_id ride along; the total is computed; limits hold', () => {
  const lines = coLines({ lines: [{ description: 'Decking', qty: '3', unit: 'each', unit_price: '150.00', section: 's2', taxable: '1', catalog_id: 9, line_total_cents: 1 }, { description: 'Credit', unit_price: '-26.00' }] });
  assert.deepEqual(lines.map(l => [l.description, l.qty, l.unit_price_cents, l.line_total_cents, l.section || null, !!l.taxable, l.catalog_id || null]), [['Decking', 3, 15000, 45000, 's2', true, 9], ['Credit', 1, -2600, -2600, null, false, null]]);
  assert.throws(() => coLines({ lines: [] }), /at least one line/);
  assert.deepEqual(coLines({ lines: [] }, { allowEmpty: true }), []);
  assert.throws(() => coLines({ lines: [{ description: 'x', qty: 0, unit_price: '1' }] }), /Quantity/);
  assert.throws(() => coLines({ lines: [{ description: 'x', qty: 1, unit_price: 'about 5' }] }), /dollar amount/);
  const legacy = coLines({ line_description: ['A', ''], line_qty: ['2', ''], line_unit: ['each', ''], line_unit_price: ['10.00', ''], line_taxable: ['1', '0'] });
  assert.deepEqual(legacy.map(l => [l.description, l.line_total_cents, !!l.taxable]), [['A', 2000, true]], 'the form posts repeated fields; a blank row is skipped');
  assert.equal(coTaxBp({ tax_pct: '6.5' }, 0), 650); assert.equal(coTaxBp({}, 700), 700);
  assert.throws(() => coTaxBp({ tax_pct: '30' }, 0), /between 0% and 25%/);
  assert.throws(() => coTaxBp({ tax_pct: '-1' }, 0), /between/);
});

// ---- the PDF ----
const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
async function pdfText(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map(page => {
    const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map(ref => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
  }).join('\n');
}
const at = new Date('2026-11-27T15:00:00Z');
const base = { number: 2, proposal_number: 'P-0009', option_label: 'Good', business: { name: 'Example Roofing' }, customer: { name: 'Test Customer' }, job: { job_code: '26-09-Test', address: '1 Test Way', customer_name: 'Test Customer' }, description: 'Extra decking, one vent not needed.', original_total_cents: 150000, drive_note: '' };
function sectioned() {
  const sections = [{ id: 's1', name: 'Added work' }, { id: 's2', name: 'Removed work' }];
  const lines = [{ id: 'l1', section: 's1', description: 'Decking sheet', qty: 3, unit: 'each', unit_price_cents: 15000, line_total_cents: 45000, taxable: true }, { id: 'l2', section: 's2', description: 'Ridge vent not needed', qty: 1, unit: 'each', unit_price_cents: -2600, line_total_cents: -2600 }];
  const t = calc.totalsOf({ sections, lines, tax_rate_bp: 600 });
  return { ...base, sections, lines, grouped: true, groups: t.sections, subtotal_cents: t.subtotal_cents, tax_rate_bp: t.tax_rate_bp, tax_cents: t.tax_cents, delta_cents: t.delta_cents, new_total_cents: 150000 + t.delta_cents };
}

test('the PDF builds with sections: each section name, its lines and subtotal, the tax, the change and the new total', async () => {
  const v = sectioned();
  assert.deepEqual([v.subtotal_cents, v.tax_cents, v.delta_cents], [42400, 2700, 45100]);
  const bytes = await P.changeOrderPdf(v, { at });
  const doc = await PDFDocument.load(bytes); assert.ok(doc.getPageCount() >= 1);
  const text = await pdfText(bytes);
  for (const s of ['Added work', 'Removed work', 'Subtotal, Added work', 'Subtotal, Removed work', 'Sales tax (6.00%)', 'Decking sheet (taxable)', '+$450.00', '-$26.00', '+$451.00', '$1,951.00']) assert.ok(text.includes(hex(s)), `${s} is printed`);
});

test('customer PDF itemizes distinct tax rates, including the tax credit for removed work', async () => {
  const view = sectioned();
  view.sections[1].tax_rate_bp = 825;
  view.lines[1].taxable = true;
  const totals = calc.totalsOf(view);
  const text = await pdfText(await P.changeOrderPdf({ ...view, ...totals, groups: totals.sections,
    new_total_cents: view.original_total_cents + totals.delta_cents }, { at }));
  for (const label of ['Sales tax (6.00%)', '+$27.00', 'Sales tax (8.25%)', '-$2.15', '+$448.85', '$1,948.85']) {
    assert.ok(text.includes(hex(label)), label);
  }
});

test('an older change order PDF is unchanged: no section heading, no tax row, no "All sections"', async () => {
  const v = { ...base, grouped: false, lines: [{ description: 'Decking', qty: 2, unit: 'sheet', unit_price_cents: 6500, line_total_cents: 13000 }], delta_cents: 13000, new_total_cents: 163000 };
  const text = await pdfText(await P.changeOrderPdf(v, { at }));
  assert.ok(text.includes(hex('Decking'))); assert.ok(text.includes(hex('+$130.00'))); assert.ok(text.includes(hex('$1,630.00')));
  for (const s of ['Subtotal,', 'Sales tax', 'All sections', '(taxable)']) assert.ok(!text.includes(hex(s)), `${s} is not printed (fixture that must fail if the old path grows a section)`);
});

// ---- the markup ----
const money = c => (c == null ? '—' : '$' + (Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const hidden = a => `<input type="hidden" name="project" value="1"><input type="hidden" name="action" value="${a}"><input type="hidden" name="id" value="9">`;
const partial = fs.readFileSync('views/partials/field-change-order-builder.ejs', 'utf8');
const draftView = (over = {}) => ({ ...sectioned(), id: 41, status: 'draft', editable: true, description: 'Scope <script>alert(1)</script>', ...over });
const renderBuilder = (drafts, extra = {}) => ejs.render(partial, { tr: identity, p: { id: 9 }, x: { co_drafts: drafts, co_presets: ['Added work', 'Removed work'], ...extra }, pid: 1, hidden, money, canEdit: true }, { filename: 'views/partials/field-change-order-builder.ejs' });
const ops = html => [...html.matchAll(/name="op" value="([a-z-]+)"/g)].map(m => m[1]);

test('builder partial: every edit is an edit-change-order post with co_id and an op; sections and lines are editable; user text is escaped', () => {
  const html = renderBuilder([draftView()]);
  assert.deepEqual([...new Set(ops(html))].sort(), ['line-add', 'line-remove', 'line-update', 'section-add', 'section-move', 'section-remove', 'section-rename', 'section-tax', 'settings']);
  assert.ok((html.match(/name="action" value="edit-change-order"/g) || []).length >= 8);
  assert.ok(html.includes('name="co_id" value="41"'));
  assert.ok(!html.includes('<script>alert(1)</script>') && html.includes('&lt;script&gt;'), 'the description is escaped');
  for (const s of ['Added work', 'Removed work', 'Subtotal, Added work', 'Sales tax (6.00%)', 'New contract total', '$1,951.00', 'Add from the catalog']) assert.ok(html.includes(s), s);
  assert.ok(html.includes('name="credit"'), 'a credit (removed work) is one tick');
  assert.ok(html.includes('&amp;co_pick=41'), 'href query strings use &amp;');
  assert.equal((html.match(/value="up"/g) || []).length, 1, 'the first section has no Up'); assert.equal((html.match(/value="down"/g) || []).length, 1, 'the last section has no Down');
});

test('builder partial: nothing for a shared change order or a login without money.edit; an older draft shows one table, no section controls', () => {
  assert.equal(renderBuilder([]).trim(), '');
  assert.equal(ejs.render(partial, { tr: identity, p: { id: 9 }, x: { co_drafts: [draftView()] }, pid: 1, hidden, money, canEdit: false }, { filename: 'views/partials/field-change-order-builder.ejs' }).trim(), '');
  const t = calc.totalsOf({ lines: [{ id: 'l1', description: 'Decking', qty: 1, unit: 'each', unit_price_cents: 5000, line_total_cents: 5000 }] });
  const old = { ...base, id: 5, status: 'draft', number: 1, grouped: false, sections: null, groups: t.sections, subtotal_cents: 5000, tax_rate_bp: 0, tax_cents: 0, delta_cents: 5000, new_total_cents: 155000 };
  const html = renderBuilder([old]);
  assert.ok(html.includes('Decking') && html.includes('+$50.00') && html.includes('$1,550.00'));
  assert.ok(!ops(html).includes('section-rename') && !ops(html).includes('section-move') && ops(html).includes('section-add'));
  assert.ok(!html.includes('Sales tax ('), 'no tax row without a rate');
});

test('builder partial: the catalog picker lists priced rows with a section choice and asks for a price when the catalog has none', () => {
  const picker = { q: 'vent', total: 2, rows: [{ catalog_id: 7, price_id: null, name: 'Ridge vent', unit: 'each', unit_price_cents: 4500 }, { catalog_id: 8, price_id: 3, name: 'Custom <b>flashing</b>', unit: 'lf', unit_price_cents: null, grade: '2', action: 'replace' }] };
  const html = renderBuilder([draftView()], { co_pick: 41, co_picker: picker });
  assert.ok(html.includes('name="catalog_id" value="7"') && html.includes('name="catalog_id" value="8"') && html.includes('name="price_id" value="3"'));
  assert.ok(html.includes('$45.00') && html.includes('no price yet'));
  assert.equal((html.match(/<input name="unit_price" inputmode="decimal" placeholder="price"/g) || []).length, 1, 'only the unpriced row asks for a price');
  assert.ok(!html.includes('<b>flashing</b>') && html.includes('&lt;b&gt;flashing'));
  assert.ok(html.includes('name="pick_q"') && html.includes('name="co_pick" value="41"'));
});

const pub = fs.readFileSync('views/public/change-order.ejs', 'utf8');
const renderPublic = (c) => ejs.render(pub, { c, error: null }, { filename: 'views/public/change-order.ejs' }).replace(/\s+/g, ' ');

test('public page: sections with their subtotals, the tax and the totals; an older change order keeps its one table', () => {
  const v = { ...sectioned(), status: 'sent', can_sign: false, public_token: 'a'.repeat(32), pdf_sha256: 'b'.repeat(64) };
  const html = renderPublic(v);
  for (const s of ['Added work', 'Removed work', 'Subtotal, Added work', 'Subtotal, Removed work', 'Sales tax (6.00%)', 'New total', '$1,951.00', '-$26.00', 'taxable']) assert.ok(html.includes(s), s);
  const t = calc.totalsOf({ lines: [{ description: 'Decking', qty: 2, unit: 'sheet', unit_price_cents: 6500, line_total_cents: 13000 }] });
  const old = renderPublic({ ...base, status: 'sent', can_sign: false, public_token: 'a'.repeat(32), pdf_sha256: 'b'.repeat(64), grouped: false, groups: t.sections, lines: [{ description: 'Decking', qty: 2, unit: 'sheet', unit_price_cents: 6500, line_total_cents: 13000 }], subtotal_cents: 13000, tax_rate_bp: 0, tax_cents: 0, delta_cents: 13000, new_total_cents: 163000 });
  assert.ok(old.includes('Decking') && old.includes('$1,630.00')); for (const s of ['Subtotal,', 'Sales tax', 'All sections']) assert.ok(!old.includes(s), `${s} absent on an older change order`);
});

test('the route and the tool wire the builder: one gated action, the migration columns, the proposal page include', () => {
  const tool = fs.readFileSync('src/tools/field-roofr.js', 'utf8');
  assert.ok(tool.includes("'edit-change-order': moneyEdit((b, s) => coBuilder.editChangeOrder(s, { ...b, id: b.co_id }))"), 'a write needs money.edit');
  assert.ok(tool.includes("import * as coBuilder from '../field/change-order-builder.js'"));
  const mig = fs.readFileSync('migrations/516_change_order_builder.sql', 'utf8');
  for (const c of ['sections JSON NULL', 'tax_rate_bp INT NOT NULL DEFAULT 0', 'subtotal_cents INT NULL', 'tax_cents INT NOT NULL DEFAULT 0']) assert.ok(mig.includes(c), c);
  assert.equal((mig.match(/ALTER TABLE/g) || []).length, 4, 'one ADD COLUMN per statement');
  assert.ok(fs.readFileSync('views/tools/field-proposal.ejs', 'utf8').includes("include('../partials/field-change-order-builder.ejs'"));
});

test('section rates are validated and taxable cents are rounded once per distinct rate, including credits', () => {
  const sections = calc.normalizeSections([
    { id: 's1', name: 'Labor', tax_rate_bp: 0 },
    { id: 's2', name: 'Materials', tax_rate_bp: 750 },
    { id: 's3', name: 'Extra materials', tax_rate_bp: 750 },
    { id: 's4', name: 'Credit' },
  ]);
  const lines = [10000, 7, 7, -100].map((line_total_cents, i) => ({
    section: sections[i].id, line_total_cents, taxable: true,
  }));
  const t = calc.totalsOf({ sections, lines, tax_rate_bp: 600 });
  assert.deepEqual(t.tax_breakdown, [
    { rate_bp: 0, taxable_cents: 10000, tax_cents: 0 },
    { rate_bp: 600, taxable_cents: -100, tax_cents: -6 },
    { rate_bp: 750, taxable_cents: 14, tax_cents: 1 },
  ]);
  assert.equal(t.tax_cents, -5);
  assert.equal(t.delta_cents, 9909);
  assert.throws(() => calc.normalizeSections([{ id: 's1', name: 'Bad', tax_rate_bp: -1 }]), /tax/i);
});
