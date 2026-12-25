// Proposal Builder v2 — render tests (no database): the Classic pricing editor's compact columns + flat-price
// label, the Sections-and-cover editor's live cover card, and the ROS view model's builder sections/chips.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ejs from 'ejs';
import { buildPrintableProposalViewModel } from '../src/ros/ros-proposal-builder.js';
import { COVER_LAYOUTS, TYPE_LABELS } from '../src/field/proposal-sections.js';

const money = c => '$' + (Number(c) / 100).toFixed(2);
const views = [path.resolve('views')];

test('Classic editor: advanced columns are marked pb-adv and the toggle + flat price label render', async () => {
  const o = { key: 'good', label: 'Good', ready: true, pricing: 'margin', mode: 'line', rate_bp: 3000, cost_cents: 100000, subtotal_cents: 142857, gross_profit_cents: 42857, margin_bp: 3000, lines: [
    { catalog_id: 7, name: 'Timberline HDZ', qty: 10, unit: 'bundle', unit_cost_cents: 3800, cost_cents: 38000, coverage: 32.8, waste_pct: 10, measure_keys: ['squares'], typed: {}, tax_bp: null, rate_bp: 3000, linked: true, show: true, line_total_cents: 54285, gross_profit_cents: 16285 }] };
  const p = { id: 9, status: 'draft', multi_select: false, show_qty: true, show_unit_price: true, options: [o], tax_rate_bp: 0 };
  const html = await ejs.renderFile(path.resolve('views/partials/field-proposal-editor.ejs'), { p, x: {}, money, tr: s => s }, { views });
  assert.match(html, /data-pb-adv-toggle/, 'advanced columns toggle');
  assert.match(html, /<th class="pb-adv">Mapping<\/th>/, 'mapping column is advanced');
  assert.match(html, /<td class="num pb-adv" data-cell="gp">/, 'gross profit cell is advanced');
  assert.match(html, /Flat price \$ \(typed price wins/, 'subtotal override is labelled as the flat price');
  assert.doesNotMatch(html, /Adjusted subtotal \$/, 'the old confusing label is gone');
});

test('Sections and cover: the cover card renders from coverPreview and the fields carry the live-mirror hooks', async () => {
  const html = await ejs.renderFile(path.resolve('views/partials/field-layout-editor.ejs'), {
    layout: { sections: [{ id: 'cover', type: 'cover', name: 'Cover', visible: true }], cover_layouts: COVER_LAYOUTS, addable: [], type_labels: TYPE_LABELS, tag_groups: [], pills: [], photo_layouts: [1, 2, 4, 6] },
    cover: { layout: 'classic', title: '' },
    coverPreview: { layout: 'classic', label: 'Classic', note: 'Company block, customer, then the cover photo under the introduction.', title: 'Proposal' },
    url: '/field/proposal', action: 'save-layout', ids: '', pid: 2, editable: true, tr: s => s,
  }, { views });
  assert.match(html, /data-pb-cover-card/, 'cover card');
  assert.match(html, /data-pb-cover-layout/, 'layout select hook');
  assert.match(html, /data-pb-cover-title/, 'title input hook');
});

test('Classic page links the builder stylesheet itself (its layout does not carry it)', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(path.resolve('views/tools/field-proposal.ejs'), 'utf8');
  assert.match(src, /proposal-builder\.css/, 'the Classic proposal page must link proposal-builder.css — page-head/layout-app do not include it on this page');
  assert.match(src, /pb-savebar/, 'sticky save bar markup');
});

test('New proposal form: a job is required, a template is not (blank start offered)', async () => {
  const { readFile } = await import('node:fs/promises');
  const form = await readFile(path.resolve('views/tools/field-proposals.ejs'), 'utf8');
  assert.match(form, /<select name="template_id"><option value="">No template — start blank<\/option>/, 'the create form offers the blank start first, select not required');
  const store = await readFile(path.resolve('src/field/proposals.js'), 'utf8');
  assert.match(store, /No-template path/, 'createProposal has the no-template branch');
  assert.match(store, /name: 'Blank \(no template\)'/, 'blank drafts are named honestly');
});

test('Design tab: cover photo grid, page builder cards, page editor and AI panel render', async () => {
  const p = { id: 9, number: null, status: 'draft', revision: 1, cover_layout: 'classic', cover_title: '', cover_photo_id: 5, job: { id: 3, job_code: '26-1-Test', customer_name: 'Test Customer', address: '1 Main St' }, job_id: 3 };
  const sections = [{ id: 'cover', type: 'cover', name: 'Cover', visible: true }, { id: 'estimate', type: 'estimate', name: 'Estimate', visible: true }, { id: 't1', type: 'text', name: 'Why choose us', visible: true, content: 'Hello **there**', format: 'rich' }];
  const x = { p, perms: null, cover_preview: { title: 'Proposal', note: 'n', label: 'Classic' }, job_photos: [{ id: 5, caption: 'Front', stage: 'before' }],
    layout: { sections, cover_layouts: [{ key: 'classic', label: 'Classic', note: 'n' }], addable: ['text'], type_labels: { cover: 'Cover', estimate: 'Estimate', text: 'Text' }, tag_groups: [{ group: 'Customer', tags: [['customer', 'Customer full name']] }], pills: [['customer_signature', 'Customer signature']] },
    design: { page_choices: [{ type: 'text', label: 'Text page', blurb: 'Write anything at all here, in your own words.' }, { type: 'pdf', label: 'Upload a PDF page', blurb: 'A PDF you already have, as pages.' }], page_blurbs: { cover: 'First page.', estimate: 'Priced options.', text: 'A page you write.' }, ai_topics: [{ key: 'why-us', label: 'Why choose us' }], ai_configured: true },
    ai_page: null, design_edit: 't1', attachments: [], max_attachments: 5, max_attachment_mb: 10 };
  const html = await ejs.renderFile(path.resolve('views/tools/field-proposal-design.ejs'), { vm: { state: 'ok', extra: x }, project: { id: 2 }, query: {}, asset: s => s, tool: { title: 'Proposal', slug: 'proposal', inputs: [] }, toolPath: () => '/field/proposal', toolkit: { key: 'field', slug: 'field' }, input: {}, icon: () => '', tr: s => s, auth: { user: { role: 'owner' } } }, { views });
  assert.match(html, /pb-tabs/, 'Build | Design tabs');
  assert.match(html, /data-pb-cover-pick="5"/, 'job photo is a pickable cover tile');
  assert.match(html, /data-pb-cover-pick=""/, 'no-photo tile');
  assert.match(html, /Write this page/, 'text page opens the editor');
  assert.match(html, /id="pb-page-text"/, 'page editor textarea');
  assert.match(html, /id="pb-doc-editor"/, 'Docs editor (vendored Vditor) mount point');
  assert.match(html, /\/static\/vendor\/vditor\/dist\/index\.min\.js/, 'vendored Vditor script, never a CDN');
  assert.match(html, /\/static\/vendor\/vditor\/dist\/index\.css/, 'vendored Vditor stylesheet');
  assert.match(html, /Draft with AI/, 'AI panel');
  assert.match(html, /Upload PDF page/, 'PDF page upload card');
  assert.match(html, /data-rp-upload/, 'cover photo upload from device');
  // Regression (stress test, Dec 15): every form must carry the proposal id exactly once.
  // hidden() already emits name="id"; a second id field submits an array, the server reads
  // NaN and every Design action failed with "Proposal is invalid".
  for (const form of html.match(/<form[\s\S]*?<\/form>/g) || []) {
    const ids = (form.match(/name="id"/g) || []).length;
    assert.ok(ids <= 1, `a Design form carries name="id" ${ids} times (must be 0 or 1)`);
  }
});

test('Design editor: an AI draft is appended below existing page text, never replaces it', async () => {
  const p = { id: 9, number: null, status: 'draft', revision: 1, cover_layout: 'classic', cover_title: '', cover_photo_id: null, job: { id: 3, job_code: '26-1-Test', customer_name: 'Test Customer', address: '1 Main St' }, job_id: 3 };
  const sections = [{ id: 't1', type: 'text', name: 'Why choose us', visible: true, content: 'MY OWN SENTENCE', format: 'rich' }];
  const x = { p, perms: null, cover_preview: { title: 'Proposal', note: 'n', label: 'Classic' }, job_photos: [],
    layout: { sections, cover_layouts: [], addable: [], type_labels: { text: 'Text' }, tag_groups: [], pills: [] },
    design: { page_choices: [], page_blurbs: {}, ai_topics: [], ai_configured: true },
    ai_page: { section_id: 't1', content: 'AI DRAFT TEXT' }, design_edit: 't1', attachments: [], max_attachments: 5, max_attachment_mb: 10 };
  const html = await ejs.renderFile(path.resolve('views/tools/field-proposal-design.ejs'), { vm: { state: 'ok', extra: x }, project: { id: 2 }, query: {}, asset: s => s, tool: { title: 'Proposal', slug: 'proposal', inputs: [] }, toolPath: () => '/field/proposal', toolkit: { key: 'field', slug: 'field' }, input: {}, icon: () => '', tr: s => s, auth: { user: { role: 'owner' } } }, { views });
  const area = html.match(/id="pb-page-text"[^>]*>([\s\S]*?)<\/textarea>/);
  assert.ok(area, 'editor textarea renders');
  assert.ok(area[1].includes('MY OWN SENTENCE'), 'existing text kept');
  assert.ok(area[1].includes('AI DRAFT TEXT'), 'AI draft present');
  assert.ok(area[1].indexOf('MY OWN SENTENCE') < area[1].indexOf('AI DRAFT TEXT'), 'AI draft below existing text');
});

test('ROS view model: builder sections follow the Classic steps and measurement chips come from the totals', () => {
  const vm = buildPrintableProposalViewModel({
    project: { id: 2, name: 'CRR' }, companyProfile: { name: 'Acme Roofing' },
    customer: { name: 'Test Customer' }, job: { id: 5, title: 'Roof replacement' },
    options: [{ title: 'Good', line_items: [{ description: 'Shingles', qty: 10, unit_cents: 12000 }] }],
    notes: 'Terms text', measureTotals: { squares: 21.5, ridge: 30 },
  });
  assert.deepEqual(vm.builder_sections.map(s => s.key), ['cover', 'estimate', 'measurements', 'photos', 'terms', 'send']);
  assert.equal(vm.builder_sections.find(s => s.key === 'estimate').state, 'done');
  assert.equal(vm.builder_sections.find(s => s.key === 'measurements').state, 'done');
  assert.deepEqual(vm.measure_chips.map(c => c.key), ['squares', 'ridge']);
  const bare = buildPrintableProposalViewModel({ options: [], notes: '' });
  assert.equal(bare.builder_sections.find(s => s.key === 'estimate').state, 'blocked');
  assert.equal(bare.builder_sections.find(s => s.key === 'measurements').state, 'todo');
});
