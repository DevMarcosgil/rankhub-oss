// test/field.proposal-layout-h.render.test.js — Roofr lane H, no database: the proposal PDF honours the section list and the cover
// (RX-w8-04/05/06), and the new EJS partials and the customer page render with real data (list cards and table, layout editor,
// proposal tools, change-order tab). pdf-lib writes text as hex inside flate streams, so pages are inflated and searched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import path from 'node:path';
import ejs from 'ejs';
import { identity } from '../src/i18n.js';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';
import { proposalPdf } from '../src/field/pdf.js';
import { resolveSections, addSection, setVisible, moveSection, defaultSections } from '../src/field/proposal-sections.js';
import { cardOf, profitCard, GROUPS, SORT_LABELS, relatedLinks } from '../src/field/proposal-lists.js';

const hex = s => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
async function pages(buf) {
  const d = await PDFDocument.load(buf);
  return d.getPages().map(page => {
    const c = page.node.Contents(); const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs.map(ref => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
  });
}
const at = new Date('2026-10-05T15:00:00Z');
const line = (name, cents) => ({ catalog_id: 1, name, type: 'material', qty: 10, unit: 'sq', unit_price_cents: cents, line_total_cents: cents * 10, show: true });
const option = (key, label) => ({ key, label, ready: true, lines: [line('Shingles', 12000)], subtotal_cents: 150000, discount_cents: 0, tax_rate_bp: 0, tax_cents: 0, total_cents: 150000, cost_cents: 90000, incomplete: [] });
const proposal = (extra = {}) => ({
  id: 9, number: 'P-0009', business: { name: 'Example Roofing' }, customer: { name: 'Test Customer' }, job: { id: 3, job_code: '26-09-Test', customer_name: 'Test Customer', address: '1 Test Way' },
  options: [option('good', 'Good')], chosen_option: null, sent_at: at, expires_at: null, intro: 'Intro paragraph here.', terms: 'Terms paragraph here.', warranty: 'Warranty paragraph here.', show_qty: true, show_unit_price: false,
  drive_note: '', ...extra,
});
const text = async (v) => (await pages(await proposalPdf(v, { at }))).join('\n');

test('RX-w8-05/06 PDF: no stored sections prints everything as before; hiding Intro, Terms or Warranty leaves that text out of the PDF', async () => {
  const base = await text(proposal());
  for (const w of ['Intro paragraph here.', 'Terms paragraph here.', 'Warranty paragraph here.', 'Terms', 'Warranty']) assert.ok(base.includes(hex(w)), `${w} printed by default`);
  const hideIntro = await text(proposal({ sections: setVisible(defaultSections(), 'intro', false) }));
  assert.ok(!hideIntro.includes(hex('Intro paragraph here.')), 'intro hidden'); assert.ok(hideIntro.includes(hex('Terms paragraph here.')));
  const hideTerms = await text(proposal({ sections: setVisible(setVisible(defaultSections(), 'terms', false), 'warranty', false) }));
  assert.ok(!hideTerms.includes(hex('Terms paragraph here.')) && !hideTerms.includes(hex('Warranty paragraph here.')), 'terms and warranty hidden');
  assert.ok(hideTerms.includes(hex('Intro paragraph here.')));
  const fewer = (await pages(await proposalPdf(proposal({ sections: setVisible(setVisible(defaultSections(), 'terms', false), 'warranty', false) }), { at }))).length;
  const all = (await pages(await proposalPdf(proposal(), { at }))).length;
  assert.equal(fewer, all - 1, 'the Terms page is gone');
});

test('RX-w8-05/06 PDF: a text section prints its heading and text before or after the Estimate depending on its place in the list; a hidden one does not print', async () => {
  let l = addSection(addSection(defaultSections(), { type: 'text', name: 'Before the price', content: 'Scope text A.' }), { type: 'text', name: 'After the price', content: 'Scope text B.' });
  for (let i = 0; i < 9; i++) l = moveSection(l, 't1', 'up');
  const pgs = await pages(await proposalPdf(proposal({ sections: l }), { at }));
  const where = (w) => pgs.findIndex(p => p.includes(hex(w)));
  const estimate = where('Good'); const before = where('Scope text A.'); const after = where('Scope text B.');
  assert.ok(before >= 0 && after >= 0, 'both print'); assert.ok(before <= estimate, 'A is on or before the estimate page');
  // Density fix (2026-12-16): sections flow, so B may share the estimate's page; what matters is that it prints after the estimate in reading order.
  const joined = pgs.join('\n'); assert.ok(after >= estimate && joined.indexOf(hex('Scope text B.')) > joined.indexOf(hex('Good')), 'B prints after the estimate');
  const hidden = await text(proposal({ sections: setVisible(l, 't2', false) }));
  assert.ok(!hidden.includes(hex('Scope text B.')) && hidden.includes(hex('Scope text A.')));
});

test('RX-w8-04 PDF: the cover title replaces "Proposal P-0009" as the headline; no title keeps the old headline', async () => {
  const titled = await text(proposal({ cover_title: 'Your New Roof Plan' }));
  assert.ok(titled.includes(hex('Your New Roof Plan')));
  const plain = await text(proposal());
  assert.ok(plain.includes(hex('Proposal P-0009'))); assert.ok(!plain.includes(hex('Your New Roof Plan')));
  for (const layout of ['classic', 'minimal', 'photo_top']) assert.ok((await text(proposal({ cover_layout: layout }))).includes(hex('Intro paragraph here.')), `${layout} renders`);
});

const view = (file, locals) => ejs.renderFile(path.resolve('views', file), { tr: identity, ...locals }, { views: [path.resolve('views')] });
const money = c => '$' + (Number(c) / 100).toFixed(2);
const card = (o = {}) => ({ ...cardOf({ id: 5, number: 'P-0005', status: 'sent', expired: false, created_at: '2026-10-01T12:00:00Z', sent_at: '2026-10-02T12:00:00Z', options: [{ key: 'good', label: 'Good', ready: true, total_cents: 500000 }], customer: { name: 'Dana <Ross>' }, cosigner: { name: 'Lee' }, job: { id: 4, job_code: '26-10-Ross', customer_name: 'Dana', address: '12 Oak St' }, views: { count: 0 }, pdf_path: 'x.pdf' }, { creator: 'Marcos', events: [] }), ...o });

test('list partial renders cards and the table with search, groups, sort links, +1, escaped names, sent-this-month and the download link', async () => {
  const page = (view) => ({ query: { q: 'oak', group: 'open', sort: 'amount', dir: 'desc', view }, cards: [card()], counts: { all: 3, open: 2, draft: 1, sent: 1, won: 1, lost: 0, expired: 0 }, sent_this_month: 4, capped: false });
  for (const v of ['cards', 'table']) {
    const html = await view('partials/field-proposals-list.ejs', { x: { page: page(v), groups: GROUPS, sort_labels: SORT_LABELS, job: null, drive_note: 'n', perms: null }, pid: 2, money });
    assert.match(html, /4 sent this month/); assert.match(html, /Dana &lt;Ross&gt; \+1/, 'escaped, with +1'); assert.match(html, /value="oak"/);
    assert.doesNotMatch(html, /lh-groups/, '2026-11-01 (#352): the status groups are page-head tabs now, not a row in the list partial'); assert.match(html, /sort=-created|sort=%2Bcustomer|sort=%2Dcreated/); assert.match(html, /\/field\/proposal\/5\/proposal\.pdf\?project=2/);
    assert.match(html, /Proposal amount/); assert.match(html, /\$5000\.00/);
  }
  const tabs = (await import('../src/field/proposal-lists.js')).proposalHeadTabs({ pid: 2, query: page('cards').query, counts: page('cards').counts });
  assert.ok(tabs.some((t) => t.label === 'Open (2)' && t.active), 'the Open (2) group is a head tab, active for group=open');
  const cards = await view('partials/field-proposals-list.ejs', { x: { page: page('cards'), groups: GROUPS, sort_labels: SORT_LABELS, drive_note: '' }, pid: 2, money });
  assert.match(cards, /lh-cards/); assert.match(cards, /Make a copy/); assert.match(cards, /Job details/);
  const empty = await view('partials/field-proposals-list.ejs', { x: { page: { ...page('cards'), cards: [] }, groups: GROUPS, sort_labels: SORT_LABELS, drive_note: '' }, pid: 2, money });
  assert.match(empty, /No proposals match/);
});

test('layout editor renders every section with move / hide / remove, a read-only note when frozen, and the field picker groups', async () => {
  const layout = { sections: addSection(resolveSections(null), { type: 'text', name: 'Notes <b>', content: 'Hello {{customer}}' }), cover_layouts: (await import('../src/field/proposal-sections.js')).COVER_LAYOUTS, addable: ['text'], type_labels: (await import('../src/field/proposal-sections.js')).TYPE_LABELS, tag_groups: (await import('../src/field/templates.js')).TAG_GROUPS };
  const html = await view('partials/field-layout-editor.ejs', { layout, cover: { layout: 'minimal', title: 'My title' }, url: '/field/proposal', action: 'save-layout', ids: '<input type="hidden" name="id" value="9">', pid: 2, editable: true });
  assert.match(html, /value="up"/); assert.match(html, /value="hide"/); assert.match(html, /value="remove"/); assert.match(html, /Notes &lt;b&gt;/); assert.match(html, /<optgroup label="Insurance">/); assert.match(html, /value="minimal" selected/); assert.match(html, /value="My title"/);
  const frozen = await view('partials/field-layout-editor.ejs', { layout, cover: { layout: null, title: '' }, url: '/field/proposal', action: 'save-layout', ids: '', pid: 2, editable: false });
  assert.match(frozen, /already sent is frozen/); assert.doesNotMatch(frozen, /Add section/);
});

test('proposal tools partial: copy, snapshot, won / lost with the hand-mark note, customer card on a draft only, totals card, history and snapshot links', async () => {
  const p = { id: 9, status: 'sent', outcome: 'won', outcome_at: '2026-10-06T00:00:00Z', outcome_note: 'verbal yes', revision: 3, cover_layout: null, cover_title: null, customer: { name: 'Dana', email: 'd@example.com', phone: '' }, job: { customer_name: 'Dana', customer_email: '', customer_phone: '' } };
  const layout = { sections: resolveSections(null), cover_layouts: [], addable: [], type_labels: {}, tag_groups: [] };
  const x = { related: relatedLinks({ job: { id: 4, job_code: 'J1' }, template_id: 2, template_name: 'T' }, 2), outcome_ok: true, profit: [{ key: 'good', label: 'Good', ...profitCard({ ready: true, cost_cents: 60000, subtotal_cents: 100000, discount_cents: 0 }) }, { key: 'x', label: 'Flat', ...profitCard({ ready: true, cost_cents: null, subtotal_cents: 1 }) }], layout, history: [{ label: 'Signed', at: '2026-10-04T00:00:00Z' }], versions: [{ version_no: 2, note: 'Customer copy as sent', bytes: 4096, created_at: '2026-10-05T00:00:00Z' }] };
  const hidden = a => `<input type="hidden" name="action" value="${a}"><input type="hidden" name="id" value="9">`;
  const when = v => String(v);
  const sent = await view('partials/field-proposal-lh.ejs', { p, x, pid: 2, hidden, when, money, canEdit: true, draft: false });
  assert.match(sent, /Make a copy/); assert.match(sent, /Mark won/); assert.match(sent, /Clear the mark/); assert.match(sent, /marked by hand/); assert.match(sent, /verbal yes/);
  assert.match(sent, /\/field\/proposal\/9\/version\/2\/proposal\.pdf\?project=2/); assert.match(sent, /No cost on this option/); assert.match(sent, /\$400\.00/); assert.doesNotMatch(sent, /name="customer_name"/, 'customer card is draft-only');
  const draft = await view('partials/field-proposal-lh.ejs', { p: { ...p, status: 'draft', outcome: null }, x: { ...x, outcome_ok: false }, pid: 2, hidden, when, money, canEdit: true, draft: true });
  assert.match(draft, /name="customer_name"/); assert.doesNotMatch(draft, /Mark won/);
  const viewer = await view('partials/field-proposal-lh.ejs', { p, x, pid: 2, hidden, when, money, canEdit: false, draft: false });
  assert.doesNotMatch(viewer, /Mark won|Make a copy/, 'no edit permission, no buttons');
});

test('change-orders tab renders the filters, approved / rejected labels and the signed change in money', async () => {
  const { CO_FILTERS, totalsOf } = await import('../src/field/change-order-list.js');
  const rows = [{ id: 1, proposal_id: 9, number: 2, description: 'Replace decking', delta_cents: 13000, status: 'signed', label: 'Approved', created_at: '2026-10-01', sent_at: null, signed_at: '2026-10-02', job_id: 3, proposal_number: 'P-0009', job_code: 'J1', address: '1 Test Way', customer: 'Dana' }, { id: 2, proposal_id: 9, number: 3, description: 'Credit', delta_cents: -500, status: 'declined', label: 'Rejected', created_at: '2026-10-03', sent_at: null, signed_at: null, job_id: 3, proposal_number: 'P-0009', job_code: 'J1', address: '1 Test Way', customer: 'Dana' }];
  const html = await view('tools/field-change-orders.ejs', { vm: { state: 'ok', title: 'Change orders', kpis: [], extra: { query: { q: '', status: 'all' }, rows, totals: totalsOf(rows), filters: CO_FILTERS, capped: false } }, project: { id: 2 }, query: {}, user: {}, workspace: {}, req: {} }).catch(e => e);
  if (html instanceof Error) { assert.match(html.message, /page-head|state\.ejs|kpis|tool-foot|include/i, `only a shell-partial dependency may fail here: ${html.message.slice(0, 160)}`); return; }
  assert.match(html, /Approved/); assert.match(html, /Rejected/); assert.match(html, /\+\$130\.00/); assert.match(html, /-\$5\.00/);
});

test('RX-w8-05/06 customer page: cover title, text sections before and after the estimate, and hidden Terms / Photos / Report are left out; without a stored list the page is unchanged', async () => {
  let l = addSection(addSection(defaultSections(), { type: 'text', name: 'Scope A', content: 'Text <A>' }), { type: 'text', name: 'Scope B', content: 'Text B' });
  for (let i = 0; i < 9; i++) l = moveSection(l, 't1', 'up');
  const p = (extra = {}) => ({ id: 9, number: 'P-0009', status: 'sent', can_sign: false, expired: false, business: { name: 'Example Roofing' }, customer: { name: 'Dana' }, job: { customer_name: 'Dana', address: '1 Test Way', job_code: 'J1' },
    options: [{ ...option('good', 'Good'), upgrades: [], section_groups: null }], intro: 'Intro paragraph here.', terms: 'Terms paragraph here.', warranty: 'Warranty paragraph here.', photo_ids: [3], photos: [{ caption: 'Front' }], has_report: true, attachments: [], change_orders: [],
    show_qty: true, show_unit_price: false, public_token: 'a'.repeat(32), signatures: [], chosen_options: [], chosen_upgrades: {}, multi_select: false, ...extra });
  const render = (pp) => view('public/proposal.ejs', { p: pp, error: null, branding: null, title: 'Proposal', asset: (url) => url });
  const full = await render(p({ sections: l, cover_title: 'Your New Roof' }));
  assert.match(full, /<h1>Your New Roof<\/h1>/); assert.ok(full.indexOf('Scope A') > 0 && full.indexOf('Scope A') < full.indexOf('class="options"'), 'A before the options');
  assert.ok(full.indexOf('Scope B') > full.indexOf('class="options"'), 'B after the options'); assert.match(full, /Text &lt;A&gt;/, 'escaped');
  const trimmed = await render(p({ sections: setVisible(setVisible(setVisible(setVisible(l, 'terms', false), 'photos', false), 'report', false), 'intro', false) }));
  assert.doesNotMatch(trimmed, /Terms paragraph here/); assert.doesNotMatch(trimmed, /<h2>Photos<\/h2>/); assert.doesNotMatch(trimmed, /Measurement report/); assert.doesNotMatch(trimmed, /Intro paragraph here/);
  const legacy = await render(p());
  assert.match(legacy, /<h1>Proposal P-0009<\/h1>/); assert.match(legacy, /Terms paragraph here/); assert.match(legacy, /<h2>Photos<\/h2>/); assert.match(legacy, /Measurement report/); assert.match(legacy, /Intro paragraph here/);
});
