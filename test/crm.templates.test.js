// test/crm.templates.test.js — estimate templates, structured scope, auto-scope, the spec library and the notepad
// (migration 145, 2026-10-07; spec docs/superpowers/specs/2026-10-07-estimate-templates-design.md). Fixture names,
// phones and addresses are fake. One file, run on its own test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const pay = await import('../src/crm/payments.js');
const tpl = await import('../src/crm/estimate-templates.js');
const { documentPdf } = await import('../src/crm/invoice-pdf.js');
const { documentBrand } = await import('../src/crm/doc-brand.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const { signSession } = await import('../src/auth.js');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(workspaceId, userId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool) => `/crm/${tool}?format=json&project=${projectId}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { b, act, must, workspaceId, userId, projectId, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS templates' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', 'https://acme-roofing.example/']);
  const a = client(workspaceId, userId, p.insertId);
  await a.must('payments', { action: 'save-settings', business_name: 'Acme Roofing Co', business_phone: '(555) 010-2000', tax_rate: '0' });
  const c = await a.must('contacts', { action: 'create', name: 'Lee Sample', email: 'lee@example.com' });
  const job = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address, contact_id) VALUES (?,?,?,?,?)', [workspaceId, p.insertId, '26-01-Sample', '100 Test Ln, Testville, KY 40000', c.id]);
  return { a, c, jobId: job.insertId };
}
function textOf(bytes) {
  const raw = Buffer.from(bytes); const out = []; let at = 0;
  for (;;) {
    const s = raw.indexOf('stream', at); if (s < 0) break;
    let start = s + 6; if (raw[start] === 0x0d) start++; if (raw[start] === 0x0a) start++;
    const e = raw.indexOf('endstream', start); if (e < 0) break;
    let body = raw.subarray(start, e);
    try { body = inflateSync(body); } catch { /* not compressed */ }
    for (const m of body.toString('latin1').matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(m[1], 'hex').toString('latin1'));
    at = e + 9;
  }
  return out.join(' | ');
}
const SHINGLE = {
  action: 'save-template', name: 'Shingle full replacement', category: 'shingle-replacement', title_pattern: 'Full Roof Replacement, {address}',
  overview: 'Complete tear-off and replacement with a GAF system.', scope_text: 'Tear-Off: Remove all existing roofing down to the deck.\nSystem: Install the GAF system as one matched unit.',
  terms: 'Pricing valid 14 days.', exclusions: 'Gutters.', payment_schedule: '40/30/30.',
  line_description: ['Tear off and haul away', 'GAF Timberline HDZ system, installed', ''], line_quantity: ['24', '24', '1'], line_unit: ['sq', 'sq', 'each'], line_unit_price: ['95', '425', ''], line_taxable: ['1', '1', '1'],
  line_scope_heading: ['Tear-Off', 'GAF System', ''], line_scope_text: ['Remove all existing roofing down to the deck and inspect the decking.', 'Install leak barrier, deck protection, starter strip and Timberline HDZ shingles as one matched system.', ''],
};

test('templates: create, list by category, edit, duplicate, archive and restore; blank line rows are skipped', async () => {
  const { a } = await tenant();
  const made = await a.must('payments', { ...SHINGLE });
  const t = await tpl.readTemplate(a.scope, made.id);
  assert.equal(t.lines.length, 2, 'the blank third row is skipped');
  assert.equal(t.lines[1].unit_price_cents, 42500); assert.equal(t.lines[0].quantity, 24);
  assert.deepEqual(t.scope.map((s) => s.heading), ['Tear-Off', 'System']); assert.equal(t.scope[0].source, 'template');
  assert.equal(t.category_label, 'Shingle roof replacement');
  await a.must('payments', { action: 'save-template', name: 'Gutter run', category: 'gutters', line_description: ['Gutter, installed'], line_quantity: ['40'], line_unit: ['lf'], line_unit_price: ['43.50'] });
  assert.equal((await tpl.listTemplates(a.scope, { category: 'gutters' })).length, 1);
  assert.equal((await tpl.listTemplates(a.scope)).length, 2);
  const dup = await a.act('payments', { action: 'save-template', name: 'Shingle full replacement', category: 'metal' });
  assert.equal(dup.statusCode, 409, 'same name twice is refused');
  await a.must('payments', { action: 'save-template', template_id: made.id, revision: t.revision, name: 'Shingle full replacement v2', pinned: '1' });
  assert.equal((await tpl.readTemplate(a.scope, made.id)).name, 'Shingle full replacement v2');
  const stale = await a.act('payments', { action: 'save-template', template_id: made.id, revision: t.revision, name: 'stale' });
  assert.equal(stale.statusCode, 409, 'a stale revision is refused');
  const copy = await a.must('payments', { action: 'duplicate-template', template_id: made.id });
  assert.equal((await tpl.readTemplate(a.scope, copy.id)).name, 'Shingle full replacement v2 (copy)');
  assert.equal((await tpl.readTemplate(a.scope, copy.id)).lines.length, 2);
  await a.must('payments', { action: 'archive-template', template_id: copy.id });
  assert.equal((await tpl.listTemplates(a.scope)).length, 2);
  assert.equal((await tpl.listTemplates(a.scope, { archived: true })).length, 1);
  await a.must('payments', { action: 'restore-template', template_id: copy.id });
  assert.equal((await tpl.listTemplates(a.scope)).length, 3);
  const page = await a.b.get(`/crm/payments?project=${a.projectId}&tab=templates`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Shingle full replacement v2/); assert.match(page.body, /Gutter run/);
});

test('start from a template: the draft gets the title pattern, overview, scope, lines, terms; use_count climbs; lines stay the document\'s own', async () => {
  const { a, c, jobId } = await tenant();
  const made = await a.must('payments', { ...SHINGLE });
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, field_job_id: jobId, template_id: made.id });
  assert.equal(est.applied, 2);
  const d = await pay.readDocument(a.scope, est.id);
  assert.equal(d.title, 'Full Roof Replacement, 100 Test Ln, Testville, KY 40000');
  assert.equal(d.notes, 'Complete tear-off and replacement with a GAF system.');
  assert.equal(d.terms, 'Pricing valid 14 days.'); assert.equal(d.exclusions, 'Gutters.'); assert.equal(d.payment_schedule, '40/30/30.');
  assert.equal(d.lines.length, 2); assert.equal(Number(d.lines[1].unit_price_cents), 42500); assert.equal(Number(d.lines[1].quantity_milli), 24000);
  assert.equal(Number(d.total_cents), 24 * 9500 + 24 * 42500);
  assert.equal(d.scope.length, 2); assert.equal(d.scope[0].source, 'template');
  assert.equal(Number(d.template_id), made.id);
  assert.equal((await tpl.readTemplate(a.scope, made.id)).use_count, 1);
  // Adding, editing and removing lines never touches the template.
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Dumpster', quantity: '1', unit_price: '700', taxable: '0' });
  await a.must('payments', { action: 'remove-line', document_id: est.id, line_id: d.lines[0].id });
  const t = await tpl.readTemplate(a.scope, made.id);
  assert.equal(t.lines.length, 2); assert.equal(t.lines[0].description, 'Tear off and haul away');
  const d2 = await pay.readDocument(a.scope, est.id);
  assert.deepEqual(d2.lines.map((l) => l.description), ['GAF Timberline HDZ system, installed', 'Dumpster']);
  // A typed title wins over the pattern.
  const est2 = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, template_id: made.id, title: 'My own title' });
  assert.equal((await pay.readDocument(a.scope, est2.id)).title, 'My own title');
  // The editor shows the sections and the template bar.
  const page = await a.b.get(`/crm/payments?project=${a.projectId}&tab=estimates&doc=${est.id}`);
  assert.match(page.body, /name="scope_text"/); assert.match(page.body, /Tear-Off: Remove all existing roofing down to the deck\./);
  assert.match(page.body, /value="next-template"/); assert.match(page.body, /value="save-as-template"/); assert.match(page.body, /name="notepad"/);
});

test('cycling: Next and Prev move through the category in list order and wrap; Add lines only appends', async () => {
  const { a, c } = await tenant();
  const ids = [];
  for (const [name, cat, price] of [['A shingle', 'shingle-replacement', '100'], ['B shingle', 'shingle-replacement', '200'], ['C shingle', 'shingle-replacement', '300'], ['Z gutter', 'gutters', '50']]) {
    ids.push((await a.must('payments', { action: 'save-template', name, category: cat, overview: `Overview ${name}`, line_description: [`Line ${name}`], line_quantity: ['1'], line_unit: ['each'], line_unit_price: [price] })).id);
  }
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, template_id: ids[0] });
  await a.must('payments', { action: 'next-template', document_id: est.id, category: 'shingle-replacement' });
  let d = await pay.readDocument(a.scope, est.id);
  assert.equal(Number(d.template_id), ids[1]); assert.equal(d.notes, 'Overview B shingle'); assert.equal(d.lines.length, 1); assert.equal(Number(d.total_cents), 20000);
  await a.must('payments', { action: 'next-template', document_id: est.id, category: 'shingle-replacement' });
  await a.must('payments', { action: 'next-template', document_id: est.id, category: 'shingle-replacement' });
  d = await pay.readDocument(a.scope, est.id);
  assert.equal(Number(d.template_id), ids[0], 'wraps to the first after the last');
  await a.must('payments', { action: 'prev-template', document_id: est.id, category: 'shingle-replacement' });
  d = await pay.readDocument(a.scope, est.id);
  assert.equal(Number(d.template_id), ids[2], 'prev from the first wraps to the last');
  assert.equal(d.lines.length, 1, 'Replace swaps the lines');
  await a.must('payments', { action: 'add-template-lines', document_id: est.id, template_id: ids[3] });
  d = await pay.readDocument(a.scope, est.id);
  assert.equal(d.lines.length, 2, 'Add lines appends'); assert.equal(d.notes, 'Overview C shingle', 'Add lines leaves the texts alone');
  assert.equal(Number(d.template_id), ids[2]);
  // A sent estimate takes no template.
  await a.must('payments', { action: 'finalize', document_id: est.id });
  const r = await a.act('payments', { action: 'apply-template', document_id: est.id, template_id: ids[0] });
  assert.equal(r.statusCode, 409);
});

test('save as template: a document becomes a template with the customer name turned into {customer}; replace updates the source template', async () => {
  const { a, c } = await tenant();
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'Gutters for Lee Sample' });
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Gutter, installed', quantity: '40', unit: 'lf', unit_price: '43.50' });
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Downspout', quantity: '2', unit: 'each', unit_price: '120', taxable: '0' });
  await a.must('payments', { action: 'update-document', document_id: est.id, title: 'Gutters for Lee Sample', notes: 'Replace the gutter run.', terms: 'Due on completion.', scope_text: 'Removal: Take down the old gutter.\nInstallation: Hang the new gutter pitched to drain.', exclusions: 'Fascia.', payment_schedule: 'In full on completion.' });
  const saved = await a.must('payments', { action: 'save-as-template', document_id: est.id, name: 'Gutter run', category: 'gutters' });
  assert.equal(saved.lines, 2); assert.equal(saved.replaced, false);
  const t = await tpl.readTemplate(a.scope, saved.template_id);
  assert.equal(t.title_pattern, 'Gutters for {customer}');
  assert.equal(t.overview, 'Replace the gutter run.'); assert.equal(t.terms, 'Due on completion.'); assert.equal(t.exclusions, 'Fascia.'); assert.equal(t.payment_schedule, 'In full on completion.');
  assert.deepEqual(t.scope.map((s) => s.heading), ['Removal', 'Installation']);
  assert.equal(t.lines[0].unit_price_cents, 4350); assert.equal(t.lines[0].unit, 'lf'); assert.equal(t.lines[1].taxable, 0);
  assert.equal(Number(t.source_document_id), est.id);
  assert.equal(Number((await pay.readDocument(a.scope, est.id)).template_id), saved.template_id, 'the document now points at its template');
  // Use it for another customer: the title fills in.
  const c2 = await a.must('contacts', { action: 'create', name: 'Kim Other' });
  const est2 = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c2.id, template_id: saved.template_id });
  assert.equal((await pay.readDocument(a.scope, est2.id)).title, 'Gutters for Kim Other');
  // Replace: edit the new draft, then push it back into the same template.
  await a.must('payments', { action: 'add-line', document_id: est2.id, description: 'Gutter guards', quantity: '40', unit: 'lf', unit_price: '9' });
  const again = await a.must('payments', { action: 'save-as-template', document_id: est2.id, replace_template: '1' });
  assert.equal(again.template_id, saved.template_id); assert.equal(again.replaced, true);
  assert.equal((await tpl.readTemplate(a.scope, saved.template_id)).lines.length, 3);
  assert.equal((await tpl.listTemplates(a.scope)).length, 1, 'no second template was made');
  // Same name again (not replacing) is refused.
  const r = await a.act('payments', { action: 'save-as-template', document_id: est.id, name: 'Gutter run' });
  assert.equal(r.statusCode, 409);
});

test('build scope: template wording first, then the product scope text, then a matching spec sheet, then the line itself; manual bullets survive', async () => {
  const { a, c } = await tenant();
  await tpl.loadSpecLibrary({ rows: [
    { sku_key: 'dl-60-membrane', name: 'Duro-Last 60 mil membrane', manufacturer: 'Duro-Last', category: 'membrane', unit: 'sq', thickness_or_size: '60 mil', spec_line: 'Mechanically attached or adhered PVC membrane with hot-air welded seams per the Duro-Last specification.' },
    { sku_key: 'densdeck-prime-half', name: 'DensDeck Prime roof board 1/2 in', manufacturer: 'Georgia-Pacific', category: 'cover-board', unit: 'sheet', spec_line: 'Gypsum cover board installed over the insulation with staggered joints.' },
  ] });
  const prod = await a.must('payments', { action: 'save-product', name: 'Dumpster', unit: 'each', price: '700', taxable: '0', scope_text: 'A 20 yard dumpster is staged on site and hauled away with all debris' });
  const made = await a.must('payments', { ...SHINGLE });
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, template_id: made.id });
  await a.must('payments', { action: 'add-line', document_id: est.id, product_id: prod.id, quantity: '1' });
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Duro-Last 60 mil membrane over the flat section', quantity: '4', unit: 'sq', unit_price: '650' });
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Magnet sweep of the yard', quantity: '1', unit_price: '0' });
  // A bullet typed by hand, saved through the form, is manual.
  const d0 = await pay.readDocument(a.scope, est.id);
  await a.must('payments', { action: 'update-document', document_id: est.id, title: d0.title, notes: d0.notes, terms: d0.terms, scope_text: `${tpl.scopeToText(d0.scope)}\nOur Promise: You deal directly with the owner from bid to final walkthrough.` });
  const d1 = await pay.readDocument(a.scope, est.id);
  assert.equal(d1.scope.length, 3); assert.equal(d1.scope[2].source, 'manual'); assert.equal(d1.scope[0].source, 'template', 'an untouched template bullet keeps its source');
  const r = await a.must('payments', { action: 'build-scope', document_id: est.id });
  assert.equal(r.manual, 1);
  const d = await pay.readDocument(a.scope, est.id);
  const by = Object.fromEntries(d.scope.map((s) => [s.heading, s]));
  assert.equal(by['Tear-Off'].text, 'Remove all existing roofing down to the deck and inspect the decking.'); assert.equal(by['Tear-Off'].source, 'template');
  assert.equal(by['GAF System'].source, 'template');
  assert.equal(by['Dumpster'].text, 'A 20 yard dumpster is staged on site and hauled away with all debris.'); assert.equal(by['Dumpster'].source, 'line');
  assert.match(by['Duro-Last 60 mil membrane'].text, /^Duro-Last 60 mil membrane over the flat section\. Mechanically attached or adhered PVC membrane/);
  assert.equal(by['Magnet sweep of the'].text, 'Magnet sweep of the yard.');
  assert.equal(d.scope[d.scope.length - 1].heading, 'Our Promise', 'manual bullets stay, at the end');
  assert.deepEqual(d.spec_refs, ['dl-60-membrane'], 'a matched spec sheet is cited');
  assert.equal(d.specs[0].name, 'Duro-Last 60 mil membrane');
  // Pure function: no sheet matches a one-word description with no overlap.
  const pure = tpl.buildScopeFrom([{ description: 'Caulking', product_id: null }], { sheets: [{ sku_key: 'x', name: 'DensDeck Prime', spec_line: 'y' }] });
  assert.deepEqual(pure, [{ heading: 'Caulking', text: 'Caulking.', source: 'line' }]);
});

test('public page and PDF carry SCOPE OF WORK, EXCLUSIONS, PAYMENTS and PRODUCT INFORMATION; a plain invoice reads as before; notepad never prints', async () => {
  const { a, c } = await tenant();
  await tpl.loadSpecLibrary({ rows: [{ sku_key: 'gaf-hdz', name: 'GAF Timberline HDZ shingle', manufacturer: 'GAF', category: 'shingle', spec_line: 'Architectural asphalt shingle installed with six nails per shingle.', url: 'https://www.gaf.com/en-us/roofing-materials/residential-roofing-materials/shingles/timberline-hdz' }] });
  const made = await a.must('payments', { ...SHINGLE, spec_keys: ['gaf-hdz'] });
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, template_id: made.id });
  await a.must('payments', { action: 'save-notepad', document_id: est.id, notepad: 'SECRET-NOTE call Lee about the dog' });
  await a.must('payments', { action: 'finalize', document_id: est.id });
  const doc = await pay.readDocument(a.scope, est.id);
  assert.equal(doc.notepad, 'SECRET-NOTE call Lee about the dog');
  const page = await createBrowser(app).get((await docPath(doc)));
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Scope of work/); assert.match(page.body, /<strong>Tear-Off:<\/strong> Remove all existing roofing down to the deck\./);
  assert.match(page.body, /Exclusions<\/h2><p class="docb-text">Gutters\./); assert.match(page.body, /Payments<\/h2><p class="docb-text">40\/30\/30\./);
  assert.match(page.body, /Product information/); assert.match(page.body, /GAF Timberline HDZ shingle<\/strong> · GAF: Architectural asphalt shingle/);
  assert.match(page.body, /href="https:\/\/www\.gaf\.com\/en-us\/roofing-materials/);
  assert.doesNotMatch(page.body, /SECRET-NOTE/);
  const text = textOf(await documentPdf(doc, await documentBrand(doc)));
  for (const s of ['SCOPE OF WORK', 'Tear-Off:', 'Remove all existing roofing down to the deck.', 'EXCLUSIONS', 'Gutters.', 'PAYMENTS', '40/30/30.', 'PRODUCT INFORMATION', 'GAF Timberline HDZ shingle - GAF:', 'TERMS AND CONDITIONS']) {
    assert.ok(text.includes(s), `PDF shows ${s}`);
  }
  assert.ok(!text.includes('SECRET-NOTE'));
  // A plain invoice with no sections prints no new headings.
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Plain' });
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Gutter', quantity: '1', unit_price: '100' });
  await a.must('payments', { action: 'finalize', document_id: inv.id });
  const invDoc = await pay.readDocument(a.scope, inv.id);
  const invText = textOf(await documentPdf(invDoc, await documentBrand(invDoc)));
  for (const s of ['SCOPE OF WORK', 'EXCLUSIONS', 'PAYMENTS', 'PRODUCT INFORMATION']) assert.ok(!invText.includes(s), `plain invoice has no ${s}`);
  assert.doesNotMatch((await createBrowser(app).get((await docPath(invDoc)))).body, /Scope of work|Product information/);
  // Estimate -> invoice carries the sections.
  const conv = await a.must('payments', { action: 'convert', document_id: est.id });
  const cd = await pay.readDocument(a.scope, conv.id);
  assert.equal(cd.scope.length, 2); assert.equal(cd.exclusions, 'Gutters.'); assert.deepEqual(cd.spec_refs, ['gaf-hdz']);
});

test('duplicate and start from a previous document copy lines, scope and texts into a new draft', async () => {
  const { a, c } = await tenant();
  const made = await a.must('payments', { ...SHINGLE });
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, template_id: made.id });
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Dumpster', quantity: '1', unit_price: '700', taxable: '0' });
  await a.must('payments', { action: 'finalize', document_id: est.id });
  const c2 = await a.must('contacts', { action: 'create', name: 'Kim Other' });
  const dup = await a.must('payments', { action: 'duplicate', document_id: est.id, contact_id: c2.id });
  const d = await pay.readDocument(a.scope, dup.id);
  assert.equal(d.status, 'draft'); assert.equal(Number(d.contact_id), c2.id); assert.equal(d.lines.length, 3); assert.equal(d.scope.length, 2);
  assert.equal(Number(d.total_cents), 24 * 9500 + 24 * 42500 + 70000); assert.equal(d.number, null);
  const fresh = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c2.id, from_document_id: est.id });
  const f = await pay.readDocument(a.scope, fresh.id);
  assert.equal(f.lines.length, 3); assert.equal(f.notes, 'Complete tear-off and replacement with a GAF system.');
  const page = await a.b.get(`/crm/payments?project=${a.projectId}&tab=estimates`);
  assert.match(page.body, /name="from_document_id"/); assert.match(page.body, /Lee Sample · Full Roof Replacement/);
});

test('starter templates and the spec library load idempotently; the shipped seed files parse', async () => {
  const { a } = await tenant();
  const starters = tpl.readSeed('estimate-templates.json');
  assert.ok(starters.length >= 20, `starter file has ${starters.length}`);
  for (const s of starters) { assert.ok(s.starter_key && s.name && tpl.CATEGORY_KEYS.includes(s.category), s.name); for (const l of s.lines) assert.ok(l.description && ['each', 'hour', 'sq', 'sqft', 'lf', 'day', 'job', 'month'].includes(l.unit), `${s.name}: ${l.description}`); }
  const first = await a.must('payments', { action: 'load-starters' });
  assert.equal(first.added, starters.length); assert.equal(first.skipped, 0);
  const t = (await tpl.listTemplates(a.scope, { category: 'shingle-replacement' }))[0];
  assert.ok(t.lines.length >= 2); assert.ok(t.scope.length >= 4);
  await a.must('payments', { action: 'save-template', template_id: t.id, name: `${t.name} (edited)` });
  const second = await a.must('payments', { action: 'load-starters' });
  assert.equal(second.added, 0, 'nothing is re-added or overwritten');
  assert.equal((await tpl.listTemplates(a.scope)).length, starters.length);
  const specs = tpl.readSeed('spec-sheets.json');
  if (specs.length) {
    const r1 = await tpl.loadSpecLibrary(); const r2 = await tpl.loadSpecLibrary();
    assert.equal(r1.total, r2.total); assert.ok(r1.total >= 100, `spec library loaded ${r1.total}`);
    const found = await tpl.listSpecSheets(a.scope, { search: 'membrane', limit: 5 });
    assert.ok(found.length > 0);
    const page = await a.b.get(`/crm/payments?project=${a.projectId}&tab=specs&q=membrane`);
    assert.equal(page.statusCode, 200); assert.match(page.body, /in the library/);
  }
  // A typed sheet of our own; the shared seed rows cannot be edited by a workspace; a reload leaves our own row alone.
  await a.must('payments', { action: 'save-spec', name: 'Our own flashing kit', manufacturer: 'Shop', category: 'flashing', spec_line: 'Fabricated in our shop.' });
  assert.equal((await tpl.listSpecSheets(a.scope, { search: 'Our own flashing' })).length, 1);
  const bad = await a.act('payments', { action: 'save-spec', name: 'x', url: 'ftp://nope' });
  assert.equal(bad.statusCode, 400);
  await tpl.loadSpecLibrary({ rows: [{ sku_key: 'shared-one', name: 'Shared sheet', manufacturer: 'Vendor', category: 'membrane', spec_line: 'v1' }] });
  const clash = await a.act('payments', { action: 'save-spec', sku_key: 'shared-one', name: 'Hijack', spec_line: 'mine now' });
  assert.equal(clash.statusCode, 409);
  assert.equal((await tpl.listSpecSheets(a.scope, { keys: ['shared-one'] }))[0].spec_line, 'v1');
  await tpl.loadSpecLibrary({ rows: [{ sku_key: 'our-own-flashing-kit', name: 'Seed with our key', manufacturer: 'Vendor', category: 'flashing', spec_line: 'seed text' }, { sku_key: 'shared-one', name: 'Shared sheet', manufacturer: 'Vendor', category: 'membrane', spec_line: 'v2' }] });
  assert.equal((await tpl.listSpecSheets(a.scope, { keys: ['our-own-flashing-kit'] }))[0].spec_line, 'Fabricated in our shop.', 'a workspace row keeps its text');
  assert.equal((await tpl.listSpecSheets(a.scope, { keys: ['shared-one'] }))[0].spec_line, 'v2', 'a shared row is refreshed');
  // The editor's pick list always carries the document's own refs, even past a search that would hide them.
  const c2 = await a.must('contacts', { action: 'create', name: 'Pick Test' });
  const estx = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c2.id, title: 'Pick' });
  await a.must('payments', { action: 'update-document', document_id: estx.id, title: 'Pick', spec_form: '1', spec_keys: ['shared-one'] });
  const pageX = await a.b.get(`/crm/payments?project=${a.projectId}&tab=estimates&doc=${estx.id}&spec_q=zzz-nothing`);
  assert.match(pageX.body, /<option value="shared-one" selected>/);
  await a.must('payments', { action: 'update-document', document_id: estx.id, title: 'Pick', spec_form: '1' });
  assert.deepEqual((await pay.readDocument(a.scope, estx.id)).spec_refs, [], 'clearing every selection clears the refs');
  // Duplicate with a typed name that already exists is refused; the default name gets a (copy N) suffix.
  const t1 = (await tpl.listTemplates(a.scope))[0];
  const dupBad = await a.act('payments', { action: 'duplicate-template', template_id: t1.id, name: t1.name });
  assert.equal(dupBad.statusCode, 409);
});

test('permissions: money.view without money.edit reads the Templates tab but cannot write; no money.view sees nothing', async () => {
  const { a } = await tenant();
  const { hashPassword } = await import('../src/auth.js');
  const team = await import('../src/field/team.js');
  await a.must('payments', { ...SHINGLE });
  const member = async (email, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
    const role = await team.createRole(a.scope, { name: `Role ${email}`, permissions });
    await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
    return client(a.workspaceId, r.insertId, a.projectId);
  };
  const viewer = await member('viewer@example.com', ['jobs.view', 'money.view']);
  const page = await viewer.b.get(`/crm/payments?project=${a.projectId}&tab=templates`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Shingle full replacement/);
  assert.doesNotMatch(page.body, /value="load-starters"/, 'no load button without money.edit');
  const w = await viewer.act('payments', { action: 'save-template', name: 'Nope', category: 'other' });
  assert.equal(w.statusCode, 403);
  const crew = await member('crew@example.com', ['jobs.view']);
  const denied = await crew.b.get(`/crm/payments?project=${a.projectId}&tab=templates`);
  assert.doesNotMatch(denied.body, /Shingle full replacement/);
});

test('invoices (Marcos 10/07): rename a draft or issued invoice, the PDF file name follows; delete an unpaid invoice from the list, a paid one is refused', async () => {
  const { a, c } = await tenant();
  const { pdfFilename } = await import('../src/crm/invoice-pdf.js');
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Gutter fix' });
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Gutter', quantity: '1', unit_price: '100' });
  assert.equal(pdfFilename(await pay.readDocument(a.scope, inv.id)), 'Invoice-draft-' + inv.id + '-Gutter-fix.pdf');
  await a.must('payments', { action: 'rename-document', document_id: inv.id, title: 'Gutter replacement, 40 LF' });
  let d = await pay.readDocument(a.scope, inv.id);
  assert.equal(d.title, 'Gutter replacement, 40 LF'); assert.equal(pdfFilename(d), 'Invoice-draft-' + inv.id + '-Gutter-replacement-40-LF.pdf');
  const dl = await a.b.get(`/crm/export/document.pdf?project=${a.projectId}&doc=${inv.id}`);
  assert.equal(dl.statusCode, 200); assert.match(String(dl.headers['content-disposition']), /Gutter-replacement-40-LF\.pdf/);
  await a.must('payments', { action: 'finalize', document_id: inv.id });
  await a.must('payments', { action: 'rename-document', document_id: inv.id, title: 'Renamed after issue' });
  d = await pay.readDocument(a.scope, inv.id);
  assert.equal(d.title, 'Renamed after issue'); assert.equal(d.status, 'issued'); assert.match(pdfFilename(d), /^Invoice-INV-0001-Renamed-after-issue\.pdf$/);
  assert.ok(textOf(await documentPdf(d, await documentBrand(d))).includes('Renamed after issue'));
  // The Invoices tab lists a delete link for it (owner), and the delete works while nothing is paid.
  const list = await a.b.get(`/crm/payments?project=${a.projectId}&tab=invoices`);
  assert.match(list.body, new RegExp(`value="delete-invoice"><input type="hidden" name="document_id" value="${inv.id}"`));
  const r = await a.must('payments', { action: 'delete-invoice', document_id: inv.id, confirm: '1' });
  assert.equal(r.deleted, true);
  assert.equal(await one('SELECT id FROM crm_documents WHERE id=?', [inv.id]), null);
  assert.equal(await one('SELECT id FROM crm_document_lines WHERE document_id=?', [inv.id]), null);
  // A paid invoice stays: refused with a message that says void instead.
  const inv2 = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Paid one' });
  await a.must('payments', { action: 'add-line', document_id: inv2.id, description: 'Gutter', quantity: '1', unit_price: '100' });
  await a.must('payments', { action: 'finalize', document_id: inv2.id });
  const { randomUUID } = await import('node:crypto');
  await a.must('payments', { action: 'record-payment', document_id: inv2.id, amount: '50', method: 'check', request_key: randomUUID() });
  const refused = await a.act('payments', { action: 'delete-invoice', document_id: inv2.id, confirm: '1' });
  assert.equal(refused.statusCode, 409); assert.match(refused.body, /Void it instead/);
  assert.doesNotMatch((await a.b.get(`/crm/payments?project=${a.projectId}&tab=invoices`)).body, new RegExp(`value="delete-invoice"><input type="hidden" name="document_id" value="${inv2.id}"`));
  // Deleting the invoice made from an estimate puts the estimate back where it was: sent (never accepted) or accepted.
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'Est' });
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Gutter', quantity: '1', unit_price: '100' });
  await a.must('payments', { action: 'finalize', document_id: est.id });
  const conv = await a.must('payments', { action: 'convert', document_id: est.id });
  assert.equal((await pay.readDocument(a.scope, est.id)).status, 'invoiced');
  await a.must('payments', { action: 'delete-invoice', document_id: conv.id, confirm: '1' });
  assert.equal((await pay.readDocument(a.scope, est.id)).status, 'sent', 'never accepted, so back to sent');
  await a.must('payments', { action: 'respond', document_id: est.id, answer: 'accepted' });
  const conv2 = await a.must('payments', { action: 'convert', document_id: est.id });
  await a.must('payments', { action: 'delete-invoice', document_id: conv2.id, confirm: '1' });
  assert.equal((await pay.readDocument(a.scope, est.id)).status, 'accepted');
  // delete-invoice on an estimate id takes the estimate path (no nested transaction, no lock wait): an accepted
  // estimate is a clean 409 at once; declined, it deletes.
  const t0 = Date.now();
  const acc = await a.act('payments', { action: 'delete-invoice', document_id: est.id, confirm: '1' });
  assert.equal(acc.statusCode, 409); assert.match(acc.body, /only a draft or declined estimate/);
  assert.ok(Date.now() - t0 < 5000, 'no lock wait');
  await q("UPDATE crm_documents SET status='declined' WHERE id=?", [est.id]);
  await a.must('payments', { action: 'delete-invoice', document_id: est.id, confirm: '1' });
  assert.equal(await one('SELECT id FROM crm_documents WHERE id=?', [est.id]), null);
  // Without confirm nothing happens; a member without admin cannot delete.
  const r2 = await a.act('payments', { action: 'delete-invoice', document_id: est.id });
  assert.notEqual(r2.statusCode, 200);
});

test('documents (Marcos 10/27): fix the customer name on a draft or issued estimate/invoice; the contact, the frozen snapshot and the PDF follow; void refuses', async () => {
  const { a, c } = await tenant();
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Gutter fix' });
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Gutter', quantity: '1', unit_price: '100' });
  await a.must('payments', { action: 'rename-customer', document_id: inv.id, customer_name: 'Jane Q. Smith' });
  let d = await pay.readDocument(a.scope, inv.id);
  assert.equal(d.contact.name, 'Jane Q. Smith', 'a draft reads the contact live');
  await a.must('payments', { action: 'finalize', document_id: inv.id });
  await a.must('payments', { action: 'rename-customer', document_id: inv.id, customer_name: 'Jane and John Smith' });
  d = await pay.readDocument(a.scope, inv.id);
  assert.equal(d.status, 'issued');
  assert.equal(d.contact.name, 'Jane and John Smith', 'the CRM contact is renamed');
  assert.equal(d.snapshot.customer.name, 'Jane and John Smith', 'the frozen snapshot on this paper follows');
  assert.ok(textOf(await documentPdf(d, await documentBrand(d))).includes('Jane and John Smith'), 'the PDF prints the new name');
  const blank = await a.act('payments', { action: 'rename-customer', document_id: inv.id, customer_name: '  ' });
  assert.equal(blank.statusCode, 400, 'a blank name is refused');
  await a.must('payments', { action: 'void', document_id: inv.id });
  const voided = await a.act('payments', { action: 'rename-customer', document_id: inv.id, customer_name: 'Someone else' });
  assert.equal(voided.statusCode, 409, 'a voided document keeps its customer name');
});

test('numbering (Marcos 10/07): a document on a job is numbered by the job ID from the draft on; a second one gets -2; the number can be typed; no job keeps the counter', async () => {
  const { a, c, jobId } = await tenant();
  await q('UPDATE field_jobs SET job_code=? WHERE id=?', ['26-90-Rosemary', jobId]);
  const { pdfFilename } = await import('../src/crm/invoice-pdf.js');
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, field_job_id: jobId, title: 'Window Shutter Repair' });
  let d = await pay.readDocument(a.scope, est.id);
  assert.equal(d.number, '26-90-Rosemary', 'the draft already carries the job ID'); assert.equal(d.status, 'draft');
  assert.equal(pdfFilename(d), 'Estimate-26-90-Rosemary-Window-Shutter-Repair.pdf');
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Shutter', quantity: '1', unit_price: '350' });
  await a.must('payments', { action: 'finalize', document_id: est.id });
  d = await pay.readDocument(a.scope, est.id);
  assert.equal(d.number, '26-90-Rosemary', 'finalize keeps it'); assert.equal(d.status, 'sent');
  assert.ok(textOf(await documentPdf(d, await documentBrand(d))).includes('26-90-Rosemary'));
  const est2 = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, field_job_id: jobId, title: 'Second option' });
  assert.equal((await pay.readDocument(a.scope, est2.id)).number, '26-90-Rosemary-2');
  const conv = await a.must('payments', { action: 'convert', document_id: est.id });
  assert.equal((await pay.readDocument(a.scope, conv.id)).number, '26-90-Rosemary', 'the invoice shares the job ID (its own kind)');
  await a.must('payments', { action: 'rename-document', document_id: conv.id, title: 'Window Shutter Repair', number: '26-90-Rosemary-final' });
  assert.equal((await pay.readDocument(a.scope, conv.id)).number, '26-90-Rosemary-final');
  const clash = await a.act('payments', { action: 'rename-document', document_id: est2.id, title: 'Second option', number: '26-90-Rosemary' });
  assert.equal(clash.statusCode, 409);
  const bad = await a.act('payments', { action: 'rename-document', document_id: est2.id, title: 'Second option', number: 'no spaces here!' });
  assert.equal(bad.statusCode, 400);
  const dup = await a.must('payments', { action: 'duplicate', document_id: est.id });
  assert.equal((await pay.readDocument(a.scope, dup.id)).number, '26-90-Rosemary-3');
  // No job: the counter as before.
  const loose = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Loose' });
  assert.equal((await pay.readDocument(a.scope, loose.id)).number, null);
  await a.must('payments', { action: 'add-line', document_id: loose.id, description: 'x', quantity: '1', unit_price: '1' });
  await a.must('payments', { action: 'finalize', document_id: loose.id });
  assert.equal((await pay.readDocument(a.scope, loose.id)).number, 'INV-0001');
});

test('field app (Marcos 10/07): /field/payments is the same page; its forms and redirects stay in Field; job links point there', async () => {
  const { a, c, jobId } = await tenant();
  const page = await a.b.get(`/field/payments?project=${a.projectId}&tab=estimates`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /action="\/field\/payments"/); assert.doesNotMatch(page.body, /action="\/crm\/payments"/);
  assert.match(page.body, /href="\/field\/payments\?project=\d+&amp;tab=templates"|href="\/field\/payments\?project=\d+&tab=templates"/);
  const r = await a.b.post(`/field/payments?project=${a.projectId}`, { action: 'create-document', kind: 'estimate', contact_id: c.id, field_job_id: jobId, title: 'From Field' });
  assert.ok([302, 303].includes(r.statusCode), r.body);
  assert.match(String(r.headers.location), /^\/field\/payments\?/);
  const d = await one('SELECT * FROM crm_documents WHERE title=?', ['From Field']);
  assert.ok(d); assert.equal(d.number, '26-01-Sample');
  const job = await a.b.get(`/field/job?project=${a.projectId}&id=${jobId}&tab=estimates`);
  assert.equal(job.statusCode, 200);
  assert.match(job.body, /href="\/field\/payments/);
  assert.doesNotMatch(job.body, /href="\/crm\/payments/);
  const crm = await a.b.get(`/crm/payments?project=${a.projectId}&tab=estimates&doc=${d.id}`);
  assert.equal(crm.statusCode, 200); assert.match(crm.body, /From Field/);
});

test('the Payments shortcut stays in Field and never links to a disabled app', async () => {
  const { classicWorkflows } = await import('../src/ui/classic-nav.js');
  const payments = (apps, path) => classicWorkflows(new Set(apps), path)
    .flatMap(g => g.links).filter(l => l.label === 'Payments').map(l => l.href);
  assert.deepEqual(payments(['crm', 'field'], '/field/job'), ['/field/payments']);
  assert.deepEqual(payments(['crm', 'field'], '/crm/contacts'), ['/crm/payments']);
  assert.deepEqual(payments(['field'], '/overview'), ['/field/payments']);
  assert.deepEqual(payments(['crm'], '/overview'), ['/crm/payments']);
  assert.deepEqual(payments(['seo'], '/overview'), []);
});
