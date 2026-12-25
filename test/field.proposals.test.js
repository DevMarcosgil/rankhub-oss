// test/field.proposals.test.js — proposals + e-sign (migration 098, src/field/proposals.js, src/routes/proposals.js).
// Same harness as test/field.checklists.test.js; PDFs go to a temp FILE_STORAGE_DIR set before the app loads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-roofr3-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, MEASURE_TOTALS, PNG_1PX, SIGNER, MIN_MARGIN_BP } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
const logOf = (jobId, kind) => q('SELECT kind, said FROM field_log WHERE job_id=? AND kind=? ORDER BY id', [jobId, kind]);

test('migration 098 creates field_proposals and field_change_orders with the contract columns', async () => {
  const cols = async (t) => Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?", [t])).map(r => [r.c, r]));
  const p = await cols('field_proposals');
  for (const c of ['id', 'workspace_id', 'project_id', 'document_id', 'job_id', 'measure_id', 'template_id', 'template_name', 'options', 'show_qty', 'show_unit_price', 'cover_photo_id', 'photo_ids', 'attach_report', 'intro', 'terms', 'warranty', 'discount_cents', 'discount_pct', 'tax_rate_bp', 'status', 'chosen_option', 'sent_at', 'viewed_at', 'signed_at', 'declined_at', 'expires_at', 'decline_reason', 'signature_id', 'pdf_path', 'pdf_sha256', 'signed_pdf_path', 'signed_pdf_sha256', 'pdf_error', 'drive_file_id', 'measure_totals', 'revision', 'created_by', 'created_at', 'updated_at']) assert.ok(p[c], `field_proposals.${c}`);
  assert.match(p.workspace_id.ty, /^int/i); assert.match(p.project_id.ty, /^int/i);
  assert.equal(p.measure_id.n, 'YES'); assert.equal(p.template_id.n, 'YES'); assert.equal(p.drive_file_id.n, 'YES');
  assert.match(p.pdf_sha256.ty, /char\(64\)/i); assert.match(p.signed_pdf_sha256.ty, /char\(64\)/i);
  assert.equal(p.options.n, 'NO');
  assert.equal(String(p.tax_rate_bp.d).replace(/'/g, ''), '0', 'customer sales tax defaults to 0');
  assert.ok(!Object.keys(p).some(c => /deposit|card|stripe|square|payment/i.test(c)), 'no payment columns');
  const c = await cols('field_change_orders');
  for (const k of ['id', 'workspace_id', 'project_id', 'proposal_id', 'number', 'description', 'lines', 'delta_cents', 'status', 'public_token', 'signature_id', 'pdf_path', 'pdf_sha256', 'drive_file_id', 'created_at', 'sent_at', 'signed_at']) assert.ok(c[k], `field_change_orders.${k}`);
  assert.match(c.public_token.ty, /char\(32\)/i);
  assert.match(c.status.ty, /^enum\('draft','sent','signed','declined'\)$/i);
  const idx = (await q("SELECT index_name AS i, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS cols FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='field_proposals' GROUP BY index_name")).map(r => r.cols);
  assert.ok(idx.includes('workspace_id,project_id,job_id'), 'job index'); assert.ok(idx.includes('document_id'), 'document index');
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name LIKE '098_field_proposals%'"));
  assert.ok(path.isAbsolute(config.fileStorageDir) && config.fileStorageDir.startsWith(process.env.FILE_STORAGE_DIR), 'FILE_STORAGE_DIR honoured');
});
const proposals = await import('../src/field/proposals.js');
const links = await import('../src/crm/public-links.js');
const templates = await import('../src/field/templates.js');
const measure = await import('../src/field/measure.js');

test('createProposal prices Good / Better / Best through priceOption (purchase tax in cost, markup and margin) with no customer tax by default (exact cents)', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.status, 'draft'); assert.equal(p.number, null); assert.equal(p.public_token, null, 'a new proposal has no link until one is made (hashed, migration 253)'); assert.equal(p.public_path, null);
  assert.equal(p.intro, 'Hello Dana, here is our proposal for 12 Test Ln, Richmond KY (24.6 squares).');
  assert.equal(p.terms, 'Payment is due on completion. No deposit is collected online.');
  assert.equal(p.template_name, 'Asphalt reroof'); assert.equal(p.show_qty, true); assert.equal(p.show_unit_price, true); assert.equal(p.attach_report, true);
  assert.equal(p.tax_rate_bp, 0, 'no customer sales tax unless typed');
  assert.equal(p.measure_totals.squares, 24.6);
  assert.deepEqual(p.options.map(o => o.key), ['good', 'better', 'best']);
  const good = p.options[0];
  assert.equal(good.label, 'Good'); assert.equal(good.pricing, 'markup'); assert.equal(good.rate_bp, 2500); assert.equal(good.min_margin_bp, MIN_MARGIN_BP); assert.equal(good.ready, true);
  assert.deepEqual(good.lines.map(l => [l.name, l.qty, l.unit_cost_cents, l.cost_cents, l.unit_price_cents, l.line_total_cents]), [
    ['Architectural shingles', 28, 9000, 267120, 11925, 333900],
    ['Synthetic underlayment', 3, 7000, 22260, 9275, 27825],
    ['Drip edge 10 ft', 12, 1200, 15264, 1590, 19080],
    ['Install labor', 25, 15000, 375000, 18750, 468750],
    ['Dump fee', 1, 45000, 45000, 56250, 56250],
  ]);
  assert.deepEqual(good.sections, { material_cents: 380805, labor_cents: 468750, other_cents: 56250 });
  assert.equal(good.cost_cents, 724644); assert.equal(good.subtotal_cents, 905805); assert.equal(good.discount_cents, 0);
  assert.equal(good.tax_rate_bp, 0); assert.equal(good.tax_cents, 0); assert.equal(good.total_cents, 905805); assert.equal(good.margin_bp, 2000);
  assert.deepEqual(good.incomplete, []); assert.equal(good.below_min_margin, false); assert.equal(good.notice, null);
  assert.equal(good.lines[0].supplier, 'ABC Supply'); assert.equal(good.lines[0].sku, 'TST-SHG'); assert.equal(good.lines[0].type, 'material');
  const better = p.options[1];
  assert.deepEqual([better.lines.at(-1).name, better.lines.at(-1).qty, better.lines.at(-1).line_total_cents], ['Ice and water shield', 2, 26182]);
  assert.equal(better.cost_cents, 744784); assert.equal(better.subtotal_cents, 968219); assert.equal(better.total_cents, 968219); assert.equal(better.margin_bp, 2308);
  const best = p.options[2];
  assert.equal(best.pricing, 'margin'); assert.deepEqual(best.incomplete, ['Ridge vent']); assert.equal(best.ready, false);
  assert.equal(best.lines.at(-1).unit_cost_cents, null); assert.equal(best.lines.at(-1).qty, 10); assert.equal(best.lines.at(-1).line_total_cents, null);
  assert.equal(best.subtotal_cents, null, 'never a partial price'); assert.equal(best.total_cents, null); assert.equal(best.below_min_margin, false, 'never flagged while incomplete');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_documents WHERE kind='proposal' AND status='draft' AND number IS NULL AND tax_rate_bp=0")).n), 1);
  assert.match((await logOf(f.job.id, 'proposal'))[0].said, /^Proposal #\d+ drafted from template "Asphalt reroof" with measure #\d+$/);
  const list = await proposals.listProposals(a.scope, { job_id: f.job.id });
  assert.equal(list.length, 1); assert.equal(list[0].options[0].total_cents, 905805); assert.equal(list[0].options[0].lines, undefined, 'list carries summaries, not lines');
});

test('BUG-011: a new proposal starts from the project sales tax (crm_payment_settings.tax_rate_bp, 109 default rate); a typed rate on create wins', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await seedRoofr(a);
  await q('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_rate_bp) VALUES (?,?,600) ON DUPLICATE KEY UPDATE tax_rate_bp=600', [a.projectId, a.workspaceId]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  assert.equal(made.tax_rate_bp, 600);
  const p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.tax_rate_bp, 600, 'the project rate is copied onto the proposal');
  const good = p.options[0];
  assert.equal(good.tax_rate_bp, 600);
  assert.equal(good.subtotal_cents, 905805);
  assert.equal(good.tax_cents, Math.round(905805 * 0.06));
  assert.equal(good.total_cents, good.subtotal_cents + good.tax_cents);
  assert.equal(Number((await one('SELECT tax_rate_bp FROM crm_documents WHERE id=?', [made.document_id])).tax_rate_bp), 600, 'the CRM document carries the same rate');
  // the default named rate alone (no settings row) also applies
  await q('DELETE FROM crm_payment_settings WHERE project_id=?', [a.projectId]);
  await q('INSERT INTO crm_tax_rates (workspace_id, project_id, name, rate_bp, is_default) VALUES (?,?,?,?,1)', [a.workspaceId, a.projectId, 'KY sales tax 6%', 600]);
  assert.equal(await proposals.defaultTaxBp(null, a.scope), 600);
  // a rate typed on the create form wins; blank means no tax line
  const typed = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id, tax_pct: '' });
  assert.equal((await proposals.readProposal(a.scope, typed.id)).tax_rate_bp, 0);
  // the create form shows the field, prefilled with the project default
  const page = await a.b.get(`/field/proposals?project=${a.projectId}&job=${f.job.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /name="tax_pct" value="6\.00"/);
});

test('updateProposal: dollar and percent discount, customer sales tax, revision guard, refusals; recomputes from the frozen lines when the template is gone (Review Focus 4)', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const r1 = await proposals.updateProposal(a.scope, { id: made.id, revision: 1, discount: '100.00', intro: 'Thanks for having us out.' });
  assert.equal(r1.revision, 2); assert.equal(r1.options[0].total_cents, 895805);
  let p = await proposals.readProposal(a.scope, made.id);
  assert.deepEqual([p.options[0].discount_cents, p.options[0].subtotal_cents, p.options[0].tax_cents, p.options[0].total_cents, p.options[0].margin_bp], [10000, 905805, 0, 895805, 1911]);
  assert.equal(p.options[1].total_cents, 958219);
  assert.equal(p.intro, 'Thanks for having us out.'); assert.equal(p.terms, 'Payment is due on completion. No deposit is collected online.', 'untouched fields stay');
  assert.equal(p.revision, 2);
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: 1, discount: '5' }), { statusCode: 409 }, 'stale revision');
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: 2, discount: '9999999' }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /larger than the Good subtotal/); return true; });
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: 2, discount_pct: '150' }), { statusCode: 400 });
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: 2, tax_pct: '30' }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /Sales tax/); return true; });
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: 2, expires_at: 'next week' }), { statusCode: 400 });
  // Review Focus 4: template and its rows deleted after the proposal exists → recompute from the frozen lines.
  await q('DELETE FROM field_template_items WHERE template_id=?', [f.template_id]);
  await q('DELETE FROM field_template_options WHERE template_id=?', [f.template_id]);
  await q('DELETE FROM field_templates WHERE id=?', [f.template_id]);
  await proposals.updateProposal(a.scope, { id: made.id, revision: 2, discount_pct: '10', tax_pct: '6', expires_at: '2027-01-31' });
  p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.template_name, 'Asphalt reroof', 'frozen copy of the template name');
  assert.equal(p.options[0].lines.length, 5, 'frozen lines survive the deleted template');
  assert.deepEqual([p.options[0].discount_cents, p.options[0].tax_rate_bp, p.options[0].tax_cents, p.options[0].total_cents, p.options[0].margin_bp], [90581, 600, 48913, 864137, 1111]);
  assert.equal(p.options[0].below_min_margin, true, '11.11% is under the 15% floor');
  assert.equal(p.discount_pct, 10); assert.equal(p.discount_cents, 0, 'percent wins when typed'); assert.equal(p.tax_rate_bp, 600);
  assert.equal(p.options[1].discount_cents, 96822, '10% of 968,219');
  assert.deepEqual(p.options[2].incomplete, ['Ridge vent'], 'a frozen incomplete option stays incomplete');
  assert.equal(String(p.expires_at instanceof Date ? p.expires_at.toISOString() : p.expires_at).slice(0, 10), '2027-02-01', '23:59 Eastern on Jan 31 is Feb 1 04:59 UTC');
  await proposals.updateProposal(a.scope, { id: made.id, revision: 3, tax_pct: '' });
  assert.equal((await proposals.readProposal(a.scope, made.id)).options[0].tax_cents, 0, 'a blank tax field means no tax');
});

test('a proposal without a measure prices only "each" items and overrides; every measured item is named', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id });
  const p = await proposals.readProposal(a.scope, made.id);
  const good = p.options[0];
  assert.equal(good.notice, proposals.NO_MEASURE); assert.equal(good.ready, false);
  assert.deepEqual(good.lines.map(l => [l.name, l.qty, l.line_total_cents]), [['Dump fee', 1, null]]);
  assert.deepEqual(good.incomplete, ['Architectural shingles (no squares measured)', 'Synthetic underlayment (no squares measured)', 'Drip edge 10 ft (no eave_ft measured)', 'Install labor (no squares measured)']);
  assert.equal(good.subtotal_cents, null); assert.equal(good.total_cents, null);
  assert.equal(p.attach_report, false); assert.equal(p.measure_id, null); assert.equal(p.measure_totals, null);
  assert.equal(p.intro, 'Hello Dana, here is our proposal for 12 Test Ln, Richmond KY (24.6 squares).', 'squares falls back to the job');
  assert.match((await logOf(f.job.id, 'proposal'))[0].said, /without a measure/);
});

test('createProposal refuses a job without a customer, a foreign measure and an archived template; a missing rate is named; reads are tenant-scoped (fixtures that must fail)', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const f = await seedRoofr(a);
  await q('UPDATE field_jobs SET contact_id=NULL WHERE id=?', [f.job.id]);
  await assert.rejects(proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /no customer/); return true; });
  const other = await a.must('board', { action: 'create', customer_name: 'Lee Park' });
  await assert.rejects(proposals.createProposal(a.scope, { job_id: other.id, template_id: f.template_id, measure_id: f.measure_id }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /another job/); return true; });
  await q('UPDATE field_templates SET active=0 WHERE id=?', [f.template_id]);
  await assert.rejects(proposals.createProposal(a.scope, { job_id: other.id, template_id: f.template_id }), { statusCode: 404 });
  await q('UPDATE field_templates SET active=1 WHERE id=?', [f.template_id]);
  await assert.rejects(proposals.createProposal(a.scope, { job_id: 999999, template_id: f.template_id }), { statusCode: 404 });
  await assert.rejects(proposals.createProposal(b.scope, { job_id: other.id, template_id: f.template_id }), { statusCode: 404 }, 'another workspace cannot use our template');
  await q("UPDATE field_template_options SET rate_bp=NULL WHERE template_id=? AND `option`='better'", [f.template_id]);
  const made = await proposals.createProposal(a.scope, { job_id: other.id, template_id: f.template_id });
  const view = await proposals.readProposal(a.scope, made.id);
  assert.ok(view.options[1].incomplete.includes('no margin or markup set on the template')); assert.equal(view.options[1].missing_rate, true);
  await assert.rejects(proposals.readProposal(b.scope, made.id), { statusCode: 404 });
  await assert.rejects(proposals.updateProposal(b.scope, { id: made.id, revision: 1, intro: 'x' }), { statusCode: 404 });
  assert.equal((await proposals.listProposals(b.scope, {})).length, 0);
  assert.equal((await proposals.listProposals(a.scope, { job_id: other.id })).length, 1);
  assert.equal((await proposals.listProposals(a.scope, { status: 'draft' })).length, 1);
  await assert.rejects(proposals.listProposals(a.scope, { status: 'paid' }), { statusCode: 400 });
  assert.deepEqual((await templates.listProposalTemplates(a.scope, { active: true })).map(t => t.name), ['Asphalt reroof']);
  assert.equal((await measure.listMeasures(a.scope, { job_id: f.job.id })).length, 1);
  await assert.rejects(measure.listMeasures(b.scope, { job_id: f.job.id }), { statusCode: 404 });
});

const pdf = await import('../src/field/pdf.js');
const { createHash } = await import('node:crypto');
const sha = b => createHash('sha256').update(b).digest('hex');

// Same per-page text extraction as the PDF density regression: decode pdf-lib's hex Tj strings.
async function pdfPageTexts(bytes) {
  const { PDFDocument, PDFArray, PDFName } = await import('@cantoo/pdf-lib');
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map(page => {
    const contents = page.node.Contents();
    const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
    const raw = refs.map(ref => {
      const stream = doc.context.lookup(ref), buffer = Buffer.from(stream.contents);
      return (String(stream.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(buffer) : buffer).toString('latin1');
    }).join('\n');
    return [...raw.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)].map(m => Buffer.from(m[1], 'hex').toString('latin1')).join(' ').replace(/\s+/g, ' ').trim();
  });
}
function assertProposalContents(pages, view, { signed = false } = {}) {
  const text = pages.join(' ');
  for (const value of ['Dana Ross', '12 Test Ln, Richmond KY', 'Good', 'Better', 'Best',
    'good option description', 'better option description', 'best option description',
    '$9,058.05', '$9,682.19', '$10,942.63', 'Terms', 'Payment is due on completion. No deposit is collected online.',
    'Warranty', 'Workmanship warranty: 5 years.', 'Assumptions and exclusions', 'written change order', 'No online payment']) {
    assert.ok(text.includes(value), `proposal PDF retains ${value}`);
  }
  for (const option of view.options) for (const line of option.lines.filter(line => line.show !== false)) {
    assert.ok(text.includes(line.name), `proposal PDF retains ${option.label}: ${line.name}`);
  }
  if (!signed) assert.ok(text.includes('Acceptance'), 'unsigned proposal retains acceptance instructions');
}

test('sendProposal: blocked by a NULL cost (names the item) and by the minimum margin; then P-0001, PDF + hash, snapshot, log; frozen afterwards (Review Focus 2)', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  await assert.rejects(proposals.sendProposal(a.scope, { id: made.id, revision: 1 }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /^Cannot send until every option is priced/); assert.match(e.message, /Best: Ridge vent/); return true; });
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  await q('UPDATE field_templates SET min_margin_bp=2100 WHERE id=?', [f.template_id]);
  await proposals.updateProposal(a.scope, { id: made.id, revision: 1 });
  await assert.rejects(proposals.sendProposal(a.scope, { id: made.id, revision: 2 }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /Good is below the minimum margin \(20\.00% < 21\.00%\)/); return true; });
  await q('UPDATE field_templates SET min_margin_bp=? WHERE id=?', [MIN_MARGIN_BP, f.template_id]);
  await proposals.updateProposal(a.scope, { id: made.id, revision: 2 });
  let p = await proposals.readProposal(a.scope, made.id);
  assert.deepEqual(p.options[2].incomplete, []); assert.equal(p.options[2].total_cents, 1094263); assert.equal(p.options[2].lines.at(-1).line_total_cents, 30286);
  assert.equal(p.status, 'draft'); assert.equal(p.pdf_sha256, null);
  await assert.rejects(proposals.sendProposal(a.scope, { id: made.id, revision: 1 }), { statusCode: 409 }, 'stale revision');
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 3 });
  assert.equal(sent.number, 'P-0001'); assert.equal(sent.status, 'sent'); assert.match(sent.pdf_sha256, /^[a-f0-9]{64}$/); assert.match(sent.public_path, /^\/p\/[a-f0-9]{32}$/);
  p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.status, 'sent'); assert.equal(p.number, 'P-0001'); assert.ok(p.sent_at instanceof Date); assert.ok(p.expires_at, 'a default expiry (30 days) is set'); assert.equal(p.can_sign, true);
  assert.equal(p.pdf_sha256, sent.pdf_sha256); assert.equal(p.pdf_path, `${a.workspaceId}/${f.job.job_code}/Proposal-${made.id}.pdf`);
  assert.equal(p.business.name, '', 'snapshot taken even with empty payment settings'); assert.equal(p.customer.name, 'Dana Ross');
  const bytes = fs.readFileSync(path.join(config.fileStorageDir, p.pdf_path));
  assert.equal(sha(bytes), p.pdf_sha256); assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  const doc = await one('SELECT number, status, snapshot, issue_date FROM crm_documents WHERE id=?', [p.document_id]);
  assert.equal(doc.number, 'P-0001'); assert.equal(doc.status, 'sent'); assert.ok(doc.issue_date); assert.equal(JSON.parse(doc.snapshot).customer.name, 'Dana Ross');
  assert.match((await logOf(f.job.id, 'proposal')).at(-1).said, /^Proposal P-0001 ready to share \(send it by email or text, or copy the link, from the proposal page\): Good \$9,058\.05, Better \$9,682\.19, Best \$10,942\.63$/);
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  const proposalOnly = await pdf.proposalPdf(p, { at: p.sent_at });
  const plainPages = await pdfPageTexts(proposalOnly);
  const report = await proposals.reportBytes(a.scope, p);
  assert.ok(report, 'the selected measurement report exists');
  const reportPages = await pdfPageTexts(report);
  const sentPages = await pdfPageTexts(bytes);
  assert.equal(plainPages.length, 3, 'the density layout flows this three-option proposal into three complete pages');
  assert.equal(reportPages.length, 4, 'typed measure report retains its cover, diagram, totals and materials pages');
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), plainPages.length + reportPages.length, 'every measurement report page is appended to the compact proposal');
  assertProposalContents(sentPages.slice(0, plainPages.length), p);
  reportPages.forEach((text, i) => assert.ok(sentPages[plainPages.length + i].includes(text), `measurement report page ${i + 1} is retained in full`));
  for (const value of ['Roof measurement report', 'Roof area (sq ft)', 'Material estimate']) assert.ok(reportPages.join(' ').includes(value), `report retains ${value}`);
  // Review Focus 2: frozen after send.
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: 4, intro: 'changed' }), (e) => { assert.equal(e.statusCode, 409); assert.match(e.message, /frozen/); return true; });
  await assert.rejects(proposals.sendProposal(a.scope, { id: made.id, revision: 4 }), { statusCode: 409 });
  const again = await proposals.readProposal(a.scope, made.id);
  assert.equal(again.pdf_sha256, sent.pdf_sha256); assert.equal(again.intro, p.intro); assert.deepEqual(again.options, p.options);
  const second = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  assert.equal((await proposals.sendProposal(a.scope, { id: second.id, revision: 1 })).number, 'P-0002');
  await assert.rejects(proposals.sendProposal(a.scope, { id: 424242, revision: 1 }), { statusCode: 404 });
  const b = await tenant('owner-b@example.com');
  await assert.rejects(proposals.sendProposal(b.scope, { id: made.id, revision: 4 }), { statusCode: 404 }, 'tenant-scoped');
});

test('proposalPdf renders the same bytes for the same input (hash stable), different bytes for a changed intro, a complete signature block when signed, and appends the report', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const view = await proposals.readProposal(a.scope, made.id);
  const at = new Date('2026-10-04T16:00:00Z');
  const first = await pdf.proposalPdf(view, { at }); const twice = await pdf.proposalPdf(view, { at });
  assert.equal(sha(first), sha(twice), 'deterministic for the same input');
  assert.notEqual(sha(await pdf.proposalPdf({ ...view, intro: 'A different intro' }, { at })), sha(first));
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  const plain = await PDFDocument.load(first);
  const plainCount = plain.getPageCount();
  assert.equal(plainCount, 3, 'the density layout flows cover, all options and legal terms across three pages');
  assertProposalContents(await pdfPageTexts(first), view);
  assert.equal(plain.getTitle(), 'Proposal');
  const png = field.parseSignaturePng(PNG_1PX);
  const signed = await pdf.proposalPdf({ ...view, number: 'P-0001', chosen_option: 'good' }, { signed: true, at, signature: { png, name: 'Pat Example', email: 'pat@example.com', signed_at: at, ip: '203.0.113.9', hash: 'a'.repeat(64) } });
  const signedDoc = await PDFDocument.load(signed);
  const signedPages = await pdfPageTexts(signed);
  assertProposalContents(signedPages, view, { signed: true });
  const signedText = signedPages.join(' ');
  for (const value of ['Signed by Pat Example <pat@example.com>', 'IP address: 203.0.113.9',
    'Document hash (SHA-256 of the document the signer viewed):', 'a'.repeat(64), 'Option chosen: Good', '$9,058.05']) {
    assert.ok(signedText.includes(value), `signed proposal retains ${value}`);
  }
  const { PDFName } = await import('@cantoo/pdf-lib');
  const images = doc => doc.context.enumerateIndirectObjects().filter(([, obj]) => obj.dict?.get(PDFName.of('Subtype'))?.toString() === '/Image').length;
  assert.ok(images(signedDoc) > images(plain), 'the signed proposal embeds the customer signature image');
  assert.doesNotMatch(signedText, /Signature image could not be embedded/);
  const withReport = await pdf.proposalPdf(view, { at, report: first });
  const combinedPages = await pdfPageTexts(withReport);
  assert.equal((await PDFDocument.load(withReport)).getPageCount(), plainCount * 2, 'all actual report pages are appended');
  assertProposalContents(combinedPages.slice(plainCount), view);
  combinedPages.forEach((text, i) => assert.ok(text.includes(`Page ${i + 1} of ${combinedPages.length}`), 'footer counts the entire proposal and appendix'));
  const badReport = await pdf.proposalPdf(view, { at, report: Buffer.from('not a pdf') });
  assert.equal((await PDFDocument.load(badReport)).getPageCount(), plainCount, 'an unreadable report is skipped, never fatal');
  assert.equal(sha(await pdf.proposalPdf(view, { at, photos: [{ buffer: Buffer.from('junk'), mime: 'image/jpeg', caption: '' }] })), sha(first), 'a broken photo is skipped');
});

const visitor = () => createBrowser(app);
// Prices the fixture (Ridge vent gets a TEST cost), creates and sends a proposal on the fixture job.
async function sendable(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  return { id: made.id, token: sent.public_path.slice(3), path: sent.public_path, hash: sent.pdf_sha256 };
}
const signBody = (s, extra = {}) => ({ ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: s.hash, ...extra });

test('isPublicPath opens the /p/ and /c/ token routes and nothing else', async () => {
  const { isPublicPath } = await import('../src/security.js');
  const t = 'a'.repeat(32);
  for (const p of [`/p/${t}`, `/p/${t}/sign`, `/p/${t}/decline`, `/p/${t}/proposal.pdf`, `/p/${t}/report.pdf`, `/c/${t}`, `/c/${t}/sign`, `/c/${t}/change-order.pdf`, `/p/${t}/change-order/2`]) assert.ok(isPublicPath(p), p);
  for (const p of ['/p/short', `/p/${t}/other`, '/p/', '/field/proposals', '/field/proposal/1/proposal.pdf', `/p/${t.toUpperCase()}`]) assert.ok(!isPublicPath(p), p);
});

test('public page: drafts are 404; the first GET marks viewed once (log + event hook); JSON carries hash and options; HTML has the pad, no payment UI', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const v = visitor();
  assert.equal((await v.get(`/p/${'f'.repeat(32)}?format=json`)).statusCode, 404);
  const draft = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const draftToken = await links.mintLink(a.scope, 'document', (await proposals.readProposal(a.scope, draft.id)).document_id);
  assert.equal((await v.get(`/p/${draftToken}?format=json`)).statusCode, 404, 'drafts are never public');
  assert.equal((await v.get(`/p/${draftToken}`)).statusCode, 404);
  const s = await sendable(a, f);
  let r = await v.get(`/p/${s.token}?format=json`); assert.equal(r.statusCode, 200, r.body);
  const j = r.json();
  assert.equal(j.number, 'P-0001'); assert.equal(j.status, 'viewed'); assert.equal(j.can_sign, true); assert.equal(j.expired, false); assert.equal(j.hash, s.hash);
  assert.deepEqual(j.options.map(o => [o.key, o.total_cents]), [['good', 905805], ['better', 968219], ['best', 1094263]]);
  assert.equal(j.options[0].lines[0].unit_price_cents, 11925, 'the template shows unit prices'); assert.equal(j.options[0].lines[0].unit_cost_cents, undefined, 'costs never reach the customer');
  assert.equal(j.options[0].lines[0].cost_cents, undefined); assert.equal(j.options[0].margin_bp, undefined, 'no margin on the customer JSON');
  assert.equal(j.options[0].tax_rate_bp, 0); assert.equal(j.has_report, true);
  assert.ok('photos' in j, 'photos key present: null when the photos module is absent, else captions'); assert.ok(j.photos === null || Array.isArray(j.photos));
  const p1 = await proposals.readProposal(a.scope, s.id); assert.equal(p1.status, 'viewed'); assert.ok(p1.viewed_at);
  await new Promise(res => setTimeout(res, 10));
  r = await v.get(`/p/${s.token}?format=json`); assert.equal(r.json().status, 'viewed');
  const p2 = await proposals.readProposal(a.scope, s.id);
  assert.equal(String(p2.viewed_at), String(p1.viewed_at), 'viewed_at is set once'); assert.equal(p2.revision, p1.revision, 'a second open changes nothing');
  assert.equal((await logOf(f.job.id, 'proposal')).filter(l => /viewed by the customer/.test(l.said)).length, 1);
  assert.equal((await one('SELECT status FROM crm_documents WHERE id=?', [p1.document_id])).status, 'viewed');
  const html = await v.get(`/p/${s.token}`); assert.equal(html.statusCode, 200);
  assert.match(html.body, /Proposal P-0001/); assert.match(html.body, /id="pad"/); assert.match(html.body, /Sign this proposal/); assert.match(html.body, new RegExp(`value="${s.hash}"`));
  assert.match(html.body, /name="option" value="good"/); assert.match(html.body, /No online payment/); assert.match(html.body, /meta name="csrf-token"/);
  assert.doesNotMatch(html.body, /Stripe|card number|Pay now|Pay deposit|deposit amount/i);
  assert.doesNotMatch(html.body, /skin-field\.css/, 'public layout, inline tokens only');
  assert.doesNotMatch(html.body.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<script>[\s\S]*?<\/script>/, ''), /#[0-9a-f]{6}\b/i, 'no hex colors in the markup');
  const pdf1 = await v.get(`/p/${s.token}/proposal.pdf`); assert.equal(pdf1.statusCode, 200); assert.match(String(pdf1.headers['content-type']), /application\/pdf/); assert.equal(pdf1.rawPayload.subarray(0, 5).toString(), '%PDF-');
  assert.doesNotMatch(html.body, /Sales tax/, 'no tax line while the rate is 0');
  const rep = await v.get(`/p/${s.token}/report.pdf`); assert.equal(rep.statusCode, 200, 'plan 2 renders the measure report on demand'); assert.equal(rep.rawPayload.subarray(0, 5).toString(), '%PDF-');
  // /d/<token> (estimates, src/routes/documents.js, not ours) shows no Accept button for a proposal and refuses a POST.
  const dPage = await v.get(`/d/${s.token}`); assert.doesNotMatch(dPage.body, /Accept estimate/);
  assert.equal((await v.post(`/d/${s.token}?format=json`, { answer: 'accepted' })).statusCode, 400, 'Not an estimate');
  assert.equal((await one('SELECT status FROM field_proposals WHERE id=?', [s.id])).status, 'viewed', 'the /d/ refusal changed nothing');
  // Staff downloads need a session and the right tenant.
  const mine = await a.b.get(`/field/proposal/${s.id}/proposal.pdf?project=${a.projectId}`); assert.equal(mine.statusCode, 200); assert.match(String(mine.headers['content-type']), /application\/pdf/);
  assert.equal((await a.b.get(`/field/proposal/${s.id}/signed.pdf?project=${a.projectId}`)).statusCode, 404, 'not signed yet');
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.b.get(`/field/proposal/${s.id}/proposal.pdf?project=${b.projectId}`)).statusCode, 404);
  assert.equal((await v.get(`/field/proposal/${s.id}/proposal.pdf`)).statusCode, 302, 'anonymous → login');
});

test('sign flow: 400 wrong hash / agree missing / unknown option / short name / non-PNG; a double tap yields one signature and a 409 (Review Focus 1); Sold at the signed price with log rows and a signed PDF; second sign 409', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const s = await sendable(a, f);
  const v = visitor();
  await v.get(`/p/${s.token}?format=json`);
  const post = (extra) => v.post(`/p/${s.token}/sign?format=json`, signBody(s, extra));
  let r = await post({ hash: 'b'.repeat(64) }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /changed since you opened it/);
  r = await post({ agree: '' }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /I agree/);
  r = await post({ option: 'platinum' }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /Unknown option/);
  r = await post({ name: 'P' }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /Full name/);
  r = await post({ signature_png: `data:image/png;base64,${Buffer.from('not a png').toString('base64')}` }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /PNG/);
  r = await post({ signature_png: '' }); assert.equal(r.statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 0, 'refused attempts store nothing');
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [f.job.id])).status, 'Needs Bid');
  // Review Focus 1: two taps a few milliseconds apart.
  const [x, y] = await Promise.all([post({}), post({})]);
  assert.deepEqual([x.statusCode, y.statusCode].sort(), [200, 409]);
  const okRes = (x.statusCode === 200 ? x : y).json();
  assert.equal(okRes.status, 'signed'); assert.equal(okRes.chosen_option, 'good'); assert.equal(okRes.total_cents, 905805);
  assert.deepEqual(okRes.job, { id: f.job.id, status: 'Sold', price_cents: 905805 });
  assert.match((x.statusCode === 409 ? x : y).json().error, /Already signed/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 1);
  const sig = await one('SELECT id, kind, document_id, signer_name, signer_email, signer_ip, user_agent, sha256, LENGTH(png) AS bytes FROM field_signatures');
  assert.equal(sig.kind, 'proposal'); assert.equal(sig.signer_name, 'Pat Example'); assert.equal(sig.signer_email, 'pat@example.com'); assert.equal(sig.sha256, s.hash); assert.equal(Number(sig.bytes), 70, 'PNG_1PX decodes to 70 bytes'); assert.ok(sig.signer_ip, 'ip recorded');
  const p = await proposals.readProposal(a.scope, s.id);
  assert.equal(p.status, 'signed'); assert.equal(p.chosen_option, 'good'); assert.ok(p.signed_at); assert.equal(Number(p.signature_id), Number(sig.id)); assert.equal(Number(sig.document_id), p.document_id);
  assert.equal(p.signatures.length, 1); assert.equal(p.signatures[0].png, undefined, 'no blob in the view');
  assert.ok(p.signed_pdf_path?.endsWith(`Proposal-${s.id}-signed.pdf`)); assert.match(p.signed_pdf_sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(p.signed_pdf_sha256, p.pdf_sha256); assert.equal(p.pdf_sha256, s.hash, 'the unsigned hash never changes'); assert.equal(p.pdf_error, null);
  assert.ok(fs.existsSync(path.join(config.fileStorageDir, p.signed_pdf_path)));
  const job = await one('SELECT status, price_cents FROM field_jobs WHERE id=?', [f.job.id]);
  assert.equal(job.status, 'Sold'); assert.equal(Number(job.price_cents), 905805);
  // journey (140): the signed proposal's Sold moves the job's deal to Won (src/field/proposals.js hook).
  assert.equal((await one('SELECT s.journey_step FROM field_jobs j JOIN crm_opportunities o ON o.id=j.opportunity_id JOIN crm_stages s ON s.id=o.stage_id WHERE j.id=?', [f.job.id])).journey_step, 'won');
  assert.deepEqual((await q('SELECT label, amount_cents, picked FROM field_bids WHERE job_id=?', [f.job.id])).map(b => [b.label, Number(b.amount_cents), Number(b.picked)]), [['Good', 905805, 1]]);
  const doc = await one('SELECT status, total_cents, subtotal_cents, discount_cents, tax_cents FROM crm_documents WHERE id=?', [p.document_id]);
  assert.deepEqual([doc.status, Number(doc.total_cents), Number(doc.subtotal_cents), Number(doc.discount_cents), Number(doc.tax_cents)], ['signed', 905805, 905805, 0, 0]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=?', [p.document_id])).n), 5);
  const log = await q('SELECT kind, said FROM field_log WHERE job_id=? ORDER BY id', [f.job.id]);
  assert.match(log.find(l => l.kind === 'status').said, /^Status: Needs Bid → Sold$/);
  assert.match(log.find(l => /^Bid option/.test(l.said)).said, /^Bid option "Good": \$9,058\.05$/);
  assert.match(log.find(l => /Customer picked/.test(l.said)).said, /^Customer picked "Good": Repair Price \(blank\) → \$9,058\.05$/);
  assert.equal(log.at(-1).kind, 'proposal'); assert.equal(log.at(-1).said, 'Signed: Good $9,058.05 by Pat Example');
  // Read-only afterwards.
  const after = (await v.get(`/p/${s.token}?format=json`)).json();
  assert.equal(after.status, 'signed'); assert.equal(after.can_sign, false); assert.equal(after.signer.name, 'Pat Example'); assert.equal(after.chosen_option, 'good');
  const html = await v.get(`/p/${s.token}`); assert.doesNotMatch(html.body, /id="pad"/); assert.match(html.body, /Signed/); assert.match(html.body, /Download the signed PDF/); assert.match(html.body, /class="opt chosen"/);
  r = await post({}); assert.equal(r.statusCode, 409); assert.match(r.json().error, /Already signed/);
  assert.equal((await v.post(`/p/${s.token}/decline?format=json`, { reason: 'too late' })).statusCode, 409);
  const pdfS = await v.get(`/p/${s.token}/proposal.pdf`); assert.equal(pdfS.statusCode, 200); assert.match(String(pdfS.headers['content-disposition']), /Proposal-P-0001-signed\.pdf/);
  assert.equal(sha(pdfS.rawPayload), p.signed_pdf_sha256);
  assert.equal((await a.b.get(`/field/proposal/${s.id}/signed.pdf?project=${a.projectId}`)).statusCode, 200);
  // A form POST (not JSON) redirects back to the page.
  const s2 = await sendable(a, f);
  const v2 = visitor(); await v2.get(`/p/${s2.token}`);
  const form = await v2.request({ method: 'POST', url: `/p/${s2.token}/sign`, payload: new URLSearchParams(signBody(s2, { option: 'better' })).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.statusCode, 303); assert.equal(form.headers.location, `/p/${s2.token}`);
  assert.equal((await one('SELECT status FROM field_proposals WHERE id=?', [s2.id])).status, 'signed');
});

test('expired link: GET is read-only and persists "expired", sign → 410, decline → 410 (Review Focus 5); a past expiry blocks send; a signed proposal never expires', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const s = await sendable(a, f);
  await q("UPDATE field_proposals SET expires_at='2020-01-01 23:59:59' WHERE id=?", [s.id]);
  const v = visitor();
  const j = (await v.get(`/p/${s.token}?format=json`)).json();
  assert.equal(j.status, 'expired'); assert.equal(j.expired, true); assert.equal(j.can_sign, false);
  assert.equal((await one('SELECT status FROM field_proposals WHERE id=?', [s.id])).status, 'expired');
  const docId = (await proposals.readProposal(a.scope, s.id)).document_id;
  assert.equal((await one('SELECT status FROM crm_documents WHERE id=?', [docId])).status, 'expired');
  assert.match((await logOf(f.job.id, 'proposal')).at(-1).said, /Proposal P-0001 expired \(link opened after/);
  const html = await v.get(`/p/${s.token}`); assert.match(html.body, /This proposal expired on/); assert.doesNotMatch(html.body, /id="pad"/);
  assert.equal((await v.post(`/p/${s.token}/sign?format=json`, signBody(s))).statusCode, 410);
  assert.equal((await v.post(`/p/${s.token}/decline?format=json`, { reason: 'x' })).statusCode, 410);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 0);
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [f.job.id])).status, 'Needs Bid');
  const second = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  await proposals.updateProposal(a.scope, { id: second.id, revision: 1, expires_at: '2020-06-01' });
  await assert.rejects(proposals.sendProposal(a.scope, { id: second.id, revision: 2 }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /expiry date is in the past/); return true; });
  await proposals.updateProposal(a.scope, { id: second.id, revision: 2, expires_at: '' });
  const sent2 = await proposals.sendProposal(a.scope, { id: second.id, revision: 3 });
  const tok2 = sent2.public_path.slice(3);
  await v.get(`/p/${tok2}?format=json`);
  assert.equal((await v.post(`/p/${tok2}/sign?format=json`, { ...SIGNER, option: 'better', signature_png: PNG_1PX, hash: sent2.pdf_sha256 })).statusCode, 200);
  await q("UPDATE field_proposals SET expires_at='2020-01-01 23:59:59' WHERE id=?", [second.id]);
  assert.equal((await v.get(`/p/${tok2}?format=json`)).json().status, 'signed', 'signed proposals do not expire');
  assert.equal(Number((await one('SELECT price_cents FROM field_jobs WHERE id=?', [f.job.id])).price_cents), 968219);
});

test('decline records the reason and blocks signing; a job already past Sold keeps its status but takes the signed price (Review Focus 3)', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const s = await sendable(a, f);
  const v = visitor();
  let r = await v.post(`/p/${s.token}/decline?format=json`, { reason: 'Going with another bid' });
  assert.equal(r.statusCode, 200); assert.equal(r.json().status, 'declined');
  const p = await proposals.readProposal(a.scope, s.id);
  assert.equal(p.status, 'declined'); assert.equal(p.decline_reason, 'Going with another bid'); assert.ok(p.declined_at); assert.equal(p.can_sign, false);
  assert.equal((await one('SELECT status FROM crm_documents WHERE id=?', [p.document_id])).status, 'declined');
  assert.match((await logOf(f.job.id, 'proposal')).at(-1).said, /^Proposal P-0001 declined by the customer: Going with another bid$/);
  r = await v.post(`/p/${s.token}/sign?format=json`, signBody(s)); assert.equal(r.statusCode, 409); assert.match(r.json().error, /declined/);
  assert.equal((await v.post(`/p/${s.token}/decline?format=json`, {})).statusCode, 200, 'declining twice is idempotent');
  const html = await v.get(`/p/${s.token}`); assert.match(html.body, /Declined/); assert.doesNotMatch(html.body, /id="pad"/);
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [f.job.id])).status, 'Needs Bid', 'a decline never moves the job');
  // Review Focus 3: Marcos already moved the job to Sold by hand when the customer signs a later proposal.
  await a.must('board', { action: 'move', job_id: f.job.id, status: 'Sold', expected_status: 'Needs Bid' });
  const s2 = await sendable(a, f);
  await v.get(`/p/${s2.token}?format=json`);
  r = await v.post(`/p/${s2.token}/sign?format=json`, signBody(s2, { option: 'best' }));
  assert.equal(r.statusCode, 200); assert.deepEqual(r.json().job, { id: f.job.id, status: 'Sold', price_cents: 1094263 });
  const job = await one('SELECT status, price_cents FROM field_jobs WHERE id=?', [f.job.id]);
  assert.equal(job.status, 'Sold'); assert.equal(Number(job.price_cents), 1094263);
  assert.equal((await logOf(f.job.id, 'proposal')).at(-1).said, 'Signed: Best $10,942.63 by Pat Example (status left Sold)');
  assert.equal((await q("SELECT id FROM field_log WHERE job_id=? AND kind='status' AND said LIKE '%→ Sold'", [f.job.id])).length, 1, 'only the manual move; the signature never moves it again');
  assert.deepEqual((await q('SELECT label, amount_cents, picked FROM field_bids WHERE job_id=?', [f.job.id])).map(b => [b.label, Number(b.amount_cents), Number(b.picked)]), [['Best', 1094263, 1]]);
  // Honest banner path: a failed signed-PDF write leaves the signature and records the error; retry clears it.
  await q("UPDATE field_proposals SET pdf_error='disk full (test)', signed_pdf_path=NULL WHERE id=?", [s2.id]);
  const retried = await proposals.retrySignedPdf(a.scope, { id: s2.id });
  assert.match(retried.sha256, /^[a-f0-9]{64}$/);
  const fixed = await proposals.readProposal(a.scope, s2.id); assert.equal(fixed.pdf_error, null); assert.ok(fixed.signed_pdf_path);
});

test('Review Focus 4: the template is deleted after the proposal was created — send works from the frozen copy and the public page shows every option', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  await q('DELETE FROM field_template_items WHERE template_id=?', [f.template_id]);
  await q('DELETE FROM field_template_options WHERE template_id=?', [f.template_id]);
  await q('DELETE FROM field_templates WHERE id=?', [f.template_id]);
  await proposals.updateProposal(a.scope, { id: made.id, revision: 1, intro: 'Updated after the template was removed.' });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 2 });
  assert.equal(sent.number, 'P-0001'); assert.match(sent.pdf_sha256, /^[a-f0-9]{64}$/);
  const v = visitor();
  const j = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.deepEqual(j.options.map(o => [o.key, o.label, o.total_cents, o.lines.length]), [['good', 'Good', 905805, 5], ['better', 'Better', 968219, 6], ['best', 'Best', 1094263, 7]]);
  const html = await v.get(sent.public_path); assert.match(html.body, /Updated after the template was removed\./); assert.match(html.body, /name="option" value="best"/);
});

test('change orders: only on a signed proposal; numbered; delta with credits; share renders PDF + hash; public page; sign records a change_order signature and leaves the job price alone; second sign 409', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const s = await sendable(a, f);
  const line = (description, qty, unit_price) => ({ description, qty, unit: 'each', unit_price });
  await assert.rejects(proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'x', lines: [line('Decking', 3, '150.00')] }), (e) => { assert.equal(e.statusCode, 409); assert.match(e.message, /signed proposal/); return true; });
  const v = visitor(); await v.get(`/p/${s.token}?format=json`);
  assert.equal((await v.post(`/p/${s.token}/sign?format=json`, signBody(s))).statusCode, 200);
  await assert.rejects(proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'x', line_description: [''], line_qty: [''], line_unit_price: [''] }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /at least one line/); return true; });
  await assert.rejects(proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'x', lines: [line('Decking', 0, '1')] }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /Quantity/); return true; });
  await assert.rejects(proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'x', lines: [line('Decking', 1, 'about 100')] }), { statusCode: 400 });
  await assert.rejects(proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: '', lines: [line('Decking', 1, '1')] }), { statusCode: 400 });
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Replace rotten decking found at tear-off; credit the unused ridge vent.',
    line_description: ['Replace decking sheet', 'Credit: ridge vent not needed', ''], line_qty: ['3', '1', ''], line_unit: ['each', 'each', ''], line_unit_price: ['150.00', '-26.00', ''] });
  assert.equal(co.number, 1); assert.equal(co.delta_cents, 42400);
  let view = await proposals.readChangeOrder(a.scope, co.id);
  assert.equal(view.status, 'draft'); assert.equal(view.can_sign, false); assert.equal(view.original_total_cents, 905805); assert.equal(view.new_total_cents, 948205); assert.equal(view.option_label, 'Good'); assert.equal(view.proposal_number, 'P-0001');
  assert.equal(view.proposal_path, null); assert.equal(view.public_token, null);
  const draftCoToken = await links.mintLink(a.scope, 'change_order', co.id);
  assert.deepEqual(view.lines.map(l => [l.description, l.qty, l.unit, l.unit_price_cents, l.line_total_cents]), [['Replace decking sheet', 3, 'each', 15000, 45000], ['Credit: ridge vent not needed', 1, 'each', -2600, -2600]]);
  assert.match((await logOf(f.job.id, 'change_order')).at(-1).said, /^Change order #1 drafted on P-0001: \+\$424\.00$/);
  assert.equal((await v.get(`/c/${draftCoToken}?format=json`)).statusCode, 404, 'drafts are never public');
  const sent = await proposals.sendChangeOrder(a.scope, { id: co.id });
  assert.equal(sent.status, 'sent'); assert.match(sent.pdf_sha256, /^[a-f0-9]{64}$/); assert.match(sent.public_path, /^\/c\/[a-f0-9]{32}$/); const coTok = sent.public_path.slice(3);
  await assert.rejects(proposals.sendChangeOrder(a.scope, { id: co.id }), { statusCode: 409 });
  view = await proposals.readChangeOrder(a.scope, co.id);
  assert.equal(view.pdf_path, `${a.workspaceId}/${f.job.job_code}/ChangeOrder-${co.id}.pdf`); assert.ok(fs.existsSync(path.join(config.fileStorageDir, view.pdf_path)));
  let r = await v.get(`/c/${coTok}?format=json`); assert.equal(r.statusCode, 200);
  assert.deepEqual([r.json().number, r.json().proposal_number, r.json().delta_cents, r.json().new_total_cents, r.json().can_sign, r.json().hash], [1, 'P-0001', 42400, 948205, true, sent.pdf_sha256]);
  const html = await v.get(`/c/${coTok}`); assert.equal(html.statusCode, 200);
  assert.match(html.body, /Change order #1/); assert.match(html.body, /id="pad"/); assert.match(html.body, /\$9,482\.05/); assert.match(html.body, /-\$26\.00/); assert.doesNotMatch(html.body, /name="option"/); assert.match(html.body, /No online payment/);
  const coSign = (extra = {}) => v.post(`/c/${coTok}/sign?format=json`, { ...SIGNER, signature_png: PNG_1PX, hash: sent.pdf_sha256, ...extra });
  assert.equal((await coSign({ hash: 'c'.repeat(64) })).statusCode, 400);
  assert.equal((await coSign({ agree: '' })).statusCode, 400);
  assert.equal((await coSign({ signature_png: 'nope' })).statusCode, 400);
  r = await coSign(); assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json(), { id: co.id, status: 'signed', delta_cents: 42400, new_total_cents: 948205 });
  assert.equal((await coSign()).statusCode, 409, 'fixture that must fail');
  view = await proposals.readChangeOrder(a.scope, co.id);
  assert.equal(view.status, 'signed'); assert.ok(view.signed_at); assert.equal(view.can_sign, false);
  assert.ok(view.pdf_path.endsWith(`ChangeOrder-${co.id}-signed.pdf`)); assert.equal(view.pdf_sha256, sent.pdf_sha256, 'the hash the signer saw stays');
  const sigs = await q('SELECT kind, document_id, signer_name FROM field_signatures ORDER BY id');
  assert.deepEqual(sigs.map(x => [x.kind, x.signer_name]), [['proposal', 'Pat Example'], ['change_order', 'Pat Example']]);
  const p = await proposals.readProposal(a.scope, s.id);
  assert.equal(Number(sigs[1].document_id), p.document_id); assert.equal(Number(view.signature_id), Number((await one("SELECT id FROM field_signatures WHERE kind='change_order'")).id));
  const job = await one('SELECT status, price_cents FROM field_jobs WHERE id=?', [f.job.id]);
  assert.equal(job.status, 'Sold'); assert.equal(Number(job.price_cents), 905805, 'a change order never changes the job price');
  assert.equal((await logOf(f.job.id, 'change_order')).at(-1).said, 'Change order #1 signed by Pat Example: +$424.00 (job price unchanged; signed total now $9,482.05)');
  assert.equal(p.change_orders.length, 1); assert.equal(p.change_orders[0].status, 'signed'); assert.equal(p.change_orders[0].public_path, null, 'staff lists hold no working address');
  assert.deepEqual((await v.get(`/p/${s.token}?format=json`)).json().change_orders, [{ number: 1, status: 'signed', delta_cents: 42400, public_path: `/p/${s.token}/change-order/1` }]);
  const coOpen = await v.get(`/p/${s.token}/change-order/1`); assert.equal(coOpen.statusCode, 303); assert.match(coOpen.headers.location, /^\/c\/[a-f0-9]{32}$/);
  assert.equal((await v.get(`${coOpen.headers.location}?format=json`)).statusCode, 200, 'the customer opens the change order from the proposal page');
  assert.equal((await v.get(`/p/${s.token}/change-order/99`)).statusCode, 404);
  const pdfC = await v.get(`/c/${coTok}/change-order.pdf`); assert.equal(pdfC.statusCode, 200); assert.match(String(pdfC.headers['content-type']), /pdf/); assert.match(String(pdfC.headers['content-disposition']), /ChangeOrder-P-0001-1-signed\.pdf/);
  const second = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Second', lines: [line('Extra vent', 2, '80')] });
  assert.equal(second.number, 2); assert.equal(second.delta_cents, 16000);
  const b = await tenant('owner-b@example.com');
  await assert.rejects(proposals.readChangeOrder(b.scope, co.id), { statusCode: 404 });
  await assert.rejects(proposals.sendChangeOrder(b.scope, { id: second.id }), { statusCode: 404 });
  await assert.rejects(proposals.createChangeOrder(b.scope, { proposal_id: s.id, description: 'x', lines: [line('x', 1, '1')] }), { statusCode: 404 });
});

test('tool pages: Proposals list + create; Proposal editor update / ready-to-share / Copy link (no send buttons) / change orders / retry; ia entries; job tab link; tenant scope', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  let page = await a.read('proposals', `&job=${f.job.id}`);
  assert.deepEqual(page.kpis.map(k => [k.label, k.value]), [['Drafts', 0], ['Out for signature', 0], ['Signed', 0], ['Signed value', '$0.00']]);
  assert.equal(page.extra.templates.length, 1); assert.equal(page.extra.measures.length, 1); assert.ok(page.extra.jobs.some(j => j.id === f.job.id)); assert.equal(page.extra.job, f.job.id);
  const made = await a.must('proposals', { action: 'create-proposal', job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  assert.ok(made.id > 0);
  assert.equal((await a.act('proposals', { action: 'create-proposal', job_id: f.job.id, template_id: 999999 })).statusCode, 404);
  assert.equal((await a.act('proposals', { action: 'nope' })).statusCode, 400);
  page = await a.read('proposals');
  assert.equal(page.extra.proposals.length, 1); assert.equal(page.kpis[0].value, 1);
  const row = page.tables[0].rows[0];
  assert.deepEqual([row.number, row.good, row.better, row.best, row.status], [`draft #${made.id}`, '$9,058.05', '$9,682.19', '$10,942.63', 'draft']);
  assert.equal((await a.read('proposals', '&status=signed')).extra.proposals.length, 0);
  let ed = await a.read('proposal', `&id=${made.id}`);
  assert.equal(ed.extra.p.status, 'draft'); assert.equal(ed.extra.p.public_token, null, 'no link on a draft');
  assert.deepEqual(ed.kpis.map(k => k.label), ['Status', 'Good', 'Better', 'Best', 'Signed']); assert.equal(ed.kpis[1].value, '$9,058.05'); assert.equal(ed.kpis[1].sub, 'margin 20.0%'); assert.equal(ed.kpis[4].value, '—');
  const upd = await a.must('proposal', { action: 'update-proposal', id: made.id, revision: 1, discount: '100.00', attach_report: '1', expires_at: '2027-03-01', intro: 'Thanks for having us out.' });
  assert.equal(upd.revision, 2); assert.equal(upd.options[0].total_cents, 895805);
  assert.equal((await a.act('proposal', { action: 'update-proposal', id: made.id, revision: 1, discount: '1' })).statusCode, 409, 'stale revision');
  const draftHtml = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.match(draftHtml.body, /name="tax_pct"/); assert.match(draftHtml.body, /Ready to share/); assert.doesNotMatch(draftHtml.body, /Sales tax \(/, 'no tax line at rate 0');
  const sent = await a.must('proposal', { action: 'send-proposal', id: made.id, revision: 2 });
  assert.equal(sent.number, 'P-0001'); assert.equal(sent.status, 'sent');
  ed = await a.read('proposal', `&id=${made.id}`);
  assert.equal(ed.extra.p.status, 'sent'); assert.equal(ed.extra.p.pdf_sha256, sent.pdf_sha256); assert.equal(ed.kpis[0].value, 'sent');
  const htmlEd = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.equal(htmlEd.statusCode, 200);
  assert.match(htmlEd.body, /Make a new customer link/); assert.ok(!htmlEd.body.includes('/p/'+'x'));
  const mk = await a.must('proposal', { action: 'proposal-link', proposal_id: made.id }); assert.match(mk.public_path, /^\/p\/[a-f0-9]{32}$/);
  assert.equal((await visitor().get(`${mk.public_path}?format=json`)).statusCode, 200, 'a link made after sending opens the proposal');
  assert.equal((await links.liveLinkCount(a.scope, 'document', ed.extra.p.document_id)), 2, 'the first link (from sending) still works beside the new one'); assert.match(htmlEd.body, /Not mirrored to Drive yet/);
  assert.match(htmlEd.body, /Send by email/, 'lane B RF-12: the page sends by email'); assert.match(htmlEd.body, /Send by text/); assert.doesNotMatch(htmlEd.body, /mailto:/i, 'never a mailto: link: sends go through the gated queue');
  assert.doesNotMatch(htmlEd.body, /deposit amount|card number|Stripe/i);
  assert.match(htmlEd.body, new RegExp(`/field/proposal/${made.id}/proposal.pdf\\?project=${a.projectId}`));
  assert.equal((await a.act('proposal', { action: 'update-proposal', id: made.id, revision: 3, intro: 'x' })).statusCode, 409, 'frozen after send');
  assert.equal((await a.act('proposal', { action: 'send-proposal', id: made.id, revision: 3 })).statusCode, 409);
  // The customer signs Good; the editor then shows the change-order panel and the Material order link.
  const v = visitor(); await v.get(`/p/${mk.public_path.slice(3)}?format=json`);
  assert.equal((await v.post(`/p/${mk.public_path.slice(3)}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 })).statusCode, 200);
  ed = await a.read('proposal', `&id=${made.id}`);
  assert.equal(ed.extra.p.status, 'signed'); assert.equal(ed.kpis[4].value, '$8,958.05'); assert.equal(ed.extra.chosen.key, 'good');
  const htmlSigned = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.match(htmlSigned.body, new RegExp(`/field/order\\?project=${a.projectId}&amp;proposal=${made.id}`)); assert.match(htmlSigned.body, /Change orders/); assert.match(htmlSigned.body, /signed\.pdf/);
  const co = await a.must('proposal', { action: 'create-change-order', id: made.id, proposal_id: made.id, description: 'Extra decking', line_description: ['Decking sheet', ''], line_qty: ['2', ''], line_unit: ['each', ''], line_unit_price: ['150', ''] });
  assert.equal(co.delta_cents, 30000); assert.equal(co.number, 1);
  const coSent = await a.must('proposal', { action: 'send-change-order', id: made.id, co_id: co.id });
  assert.equal(coSent.status, 'sent');
  ed = await a.read('proposal', `&id=${made.id}`);
  assert.equal(ed.extra.p.change_orders[0].status, 'sent'); assert.equal(ed.extra.p.change_orders[0].delta_cents, 30000);
  assert.equal((await a.act('proposal', { action: 'send-change-order', id: made.id, co_id: co.id })).statusCode, 409);
  assert.equal((await a.act('proposal', { action: 'retry-pdf', id: made.id })).statusCode, 200, 'retry on a signed proposal re-renders');
  // ia entries + the job page tab link.
  const { findToolkit } = await import('../src/ia.js');
  const slugs = findToolkit('field').sections.flatMap(s => s.tools).map(t => [t.slug, t.title]);
  for (const pair of [['proposals', 'Proposals'], ['proposal', 'Proposal']]) assert.ok(slugs.some(([s, t]) => s === pair[0] && t === pair[1]), pair.join(' '));
  const jobHtml = await a.b.get(`/field/job?project=${a.projectId}&job=${f.job.id}`);
  assert.match(jobHtml.body, new RegExp(`href="/field/proposals\\?project=${a.projectId}&amp;job=${f.job.id}"[^>]*>Proposals<`));
  // Tenant scope on every page.
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.b.get(`/field/proposal?format=json&project=${b.projectId}&id=${made.id}`)).statusCode, 404);
  assert.equal((await b.read('proposals')).extra.proposals.length, 0);
});

test('permissions (096): a Crew role without money.view gets 403 on both pages and the staff PDF; a viewer (money.view, no money.edit) reads but every write is 403 and changes nothing', async () => {
  const { hashPassword } = await import('../src/auth.js');
  const team = await import('../src/field/team.js');
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const other = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  await proposals.sendProposal(a.scope, { id: other.id, revision: 1 });
  const login = async (email, role) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', role]);
    return { userId: r.insertId, b: createBrowser(app, { cookie: `rh_session=${session(r.insertId, a.workspaceId)}` }) };
  };
  const crew = await login('crew@example.com', 'member');
  await team.seedDefaultRoles(a.scope);
  await team.setUserRole(a.scope, { user_id: crew.userId, role_id: (await team.listRoles(a.scope)).find(r => r.name === 'Crew').id });
  for (const url of [`/field/proposals?format=json&project=${a.projectId}`, `/field/proposal?format=json&project=${a.projectId}&id=${made.id}`]) {
    const r = await crew.b.get(url); assert.equal(r.statusCode, 403, url); assert.equal(r.json().denied, 'money.view'); assert.ok(!r.json().extra?.proposals && !r.json().extra?.p, 'no rows leak');
  }
  const html = await crew.b.get(`/field/proposals?project=${a.projectId}`); assert.equal(html.statusCode, 403); assert.doesNotMatch(html.body, /9,058\.05/);
  assert.equal((await crew.b.get(`/field/proposal/${other.id}/proposal.pdf?project=${a.projectId}`)).statusCode, 403);
  const viewer = await login('viewer@example.com', 'viewer');
  assert.equal((await viewer.b.get(`/field/proposals?format=json&project=${a.projectId}`)).statusCode, 200);
  const w = await viewer.b.post(`/field/proposal?format=json&project=${a.projectId}`, { action: 'update-proposal', id: made.id, revision: 1, intro: 'Changed by a viewer' });
  assert.equal(w.statusCode, 403);
  assert.equal((await viewer.b.post(`/field/proposals?format=json&project=${a.projectId}`, { action: 'create-proposal', job_id: f.job.id, template_id: f.template_id })).statusCode, 403);
  const p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.revision, 1); assert.notEqual(p.intro, 'Changed by a viewer');
  assert.equal((await proposals.listProposals(a.scope, {})).length, 2, 'the refused create stored nothing');
});

test('workflow triggers: proposal.sent at send, proposal.signed and job.status (agreed payload) at signing, job.status from moveJob, null contact allowed, nothing for a refused or no-op move; the catalogue lists the Field triggers', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const wf = await import('../src/crm/workflows.js');
  const cat = wf.catalogue().triggers.filter(t => t.category === 'Field');
  assert.deepEqual(cat.map(t => t.key).sort(), ['calendar_event.created', 'calendar_event.deleted', 'calendar_event.finished', 'calendar_event.upcoming', 'calendar_event.updated', 'change_order.status', 'invoice.status', 'job.assignee_changed', 'job.owner_changed', 'job.status', 'job.tags_changed', 'material_order.status', 'proposal.declined', 'proposal.sent', 'proposal.signed', 'proposal.viewed', 'proposal_stale', 'work_order.status']); // Roofr lane J adds the status-scan triggers and proposal_stale; #546 adds the calendar_event triggers
  assert.ok(cat.every(t => t.status === 'live' && t.flag === null && t.label));
  const crm = (tool) => `/crm/${tool}?format=json&project=${a.projectId}`;
  const build = async (name, trigger) => {
    let r = await a.b.post(crm('workflows'), { action: 'create-workflow', name }); assert.equal(r.statusCode, 200, r.body); const w = r.json().result;
    r = await a.b.post(crm('workflows'), { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: trigger }, steps: [{ id: 't', type: 'add_contact_tag', config: { tag: `tag-${trigger}` } }] }) }); assert.equal(r.statusCode, 200, r.body);
    r = await a.b.post(crm('workflows'), { action: 'publish', workflow_id: w.id }); assert.equal(r.statusCode, 200, r.body);
    return w;
  };
  await build('On signed', 'proposal.signed'); await build('On status', 'job.status'); await build('On sent', 'proposal.sent');
  await build('On docs', 'documents_contracts'); // GHL-487: sent, viewed, signed and declined, each with its status
  const events = (type) => q('SELECT event_type, contact_id, payload FROM crm_workflow_events WHERE event_type=? ORDER BY id', [type]);
  const pl = (r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload);
  const contact = Number(f.job.contact_id);
  const s = await sendable(a, f);
  const sentEv = await events('proposal.sent'); assert.equal(sentEv.length, 1); assert.equal(pl(sentEv[0]).number, 'P-0001'); assert.equal(pl(sentEv[0]).proposal_id, s.id);
  const v = visitor(); await v.get(`/p/${s.token}?format=json`);
  assert.equal((await events('proposal.viewed')).length, 0, 'the outbox only writes for a published listener; none listens for viewed');
  assert.equal((await v.post(`/p/${s.token}/sign?format=json`, signBody(s))).statusCode, 200);
  const signedEv = await events('proposal.signed'); assert.equal(signedEv.length, 1);
  assert.deepEqual(pl(signedEv[0]), { proposal_id: s.id, number: 'P-0001', option: 'good', options: ['good'], total_cents: 905805, job_id: f.job.id });
  assert.equal(Number(signedEv[0].contact_id), contact);
  const docEv = await events('documents_contracts');
  assert.deepEqual(docEv.map((e) => pl(e).status), ['sent', 'viewed', 'signed'], 'one documents_contracts event per step, in order');
  assert.ok(docEv.every((e) => pl(e).proposal_id === s.id && Number(e.contact_id) === contact));
  let moved = await events('job.status'); assert.equal(moved.length, 1);
  assert.deepEqual(pl(moved[0]), { job_id: f.job.id, contact_id: contact, from: 'Needs Bid', to: 'Sold' }); assert.equal(Number(moved[0].contact_id), contact);
  await a.must('board', { action: 'move', job_id: f.job.id, status: 'Scheduled', expected_status: 'Sold' });
  moved = await events('job.status'); assert.equal(moved.length, 2);
  assert.deepEqual(pl(moved[1]), { job_id: f.job.id, contact_id: contact, from: 'Sold', to: 'Scheduled' });
  assert.equal((await a.act('board', { action: 'move', job_id: f.job.id, status: 'Sold', expected_status: 'Needs Bid' })).statusCode, 409, 'the 409 rule still holds');
  await a.must('board', { action: 'move', job_id: f.job.id, status: 'Scheduled', expected_status: 'Scheduled' });
  assert.equal((await events('job.status')).length, 2, 'a refused move and a no-op move emit nothing');
  // A job without a customer still emits, with a null contact (JobNimbus lane agreement; 104 makes runs nullable too).
  await q('UPDATE field_jobs SET contact_id=NULL WHERE id=?', [f.job.id]);
  await a.must('board', { action: 'move', job_id: f.job.id, status: 'In Progress', expected_status: 'Scheduled' });
  moved = await events('job.status'); assert.equal(moved.length, 3);
  assert.equal(moved[2].contact_id, null); assert.deepEqual(pl(moved[2]), { job_id: f.job.id, contact_id: null, from: 'Scheduled', to: 'In Progress' });
  const bWs = await tenant('owner-b@example.com');
  const otherJob = await bWs.must('board', { action: 'create', customer_name: 'Sam Lee' });
  await bWs.must('board', { action: 'move', job_id: otherJob.id, status: 'Sold', expected_status: 'Needs Bid' });
  assert.equal((await events('job.status')).length, 3, 'another workspace without a listener writes no event');
});

test('crm_documents.field_job_id is filled on proposal creation only when the column exists (JobNimbus lane, migration 104)', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const hasCol = async () => !!(await one("SELECT 1 AS x FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_documents' AND column_name='field_job_id'"));
  const native = await hasCol();
  let added = false;
  try {
    if (!native) {
      // Without the column: creation works and nothing is written.
      proposals.resetSchemaCache();
      assert.equal(await proposals.hasFieldJobIdColumn(), false);
      const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id });
      const doc = await one('SELECT * FROM crm_documents WHERE id=?', [made.document_id]);
      assert.equal('field_job_id' in doc, false);
      // Simulate migration 104 for this test only.
      await q('ALTER TABLE crm_documents ADD COLUMN field_job_id BIGINT NULL');
      added = true;
    }
    proposals.resetSchemaCache();
    assert.equal(await proposals.hasFieldJobIdColumn(), true);
    const made2 = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
    assert.equal(Number((await one('SELECT field_job_id FROM crm_documents WHERE id=?', [made2.document_id])).field_job_id), f.job.id);
  } finally {
    if (added) await q('ALTER TABLE crm_documents DROP COLUMN field_job_id');
    proposals.resetSchemaCache();
  }
});

test('with migration 104 on main, a proposal lists on the job Estimates & invoices tab: opens on /field/proposal, shares /p/ only once sent, and a role without money.view sees no amount or link', async () => {
  const { hashPassword } = await import('../src/auth.js');
  const team = await import('../src/field/team.js');
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  proposals.resetSchemaCache();
  assert.equal(await proposals.hasFieldJobIdColumn(), true, 'migration 104 is merged, so the column exists natively');
  const draft = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const s = await sendable(a, f);
  for (const id of [draft.document_id]) assert.equal(Number((await one('SELECT field_job_id FROM crm_documents WHERE id=?', [id])).field_job_id), f.job.id, 'written in the INSERT');
  const docs = (await a.read('job', `&job=${f.job.id}&tab=estimates`)).extra.record.estimates;
  const byKind = docs.filter(d => d.kind === 'proposal');
  assert.equal(byKind.length, 2);
  const dRow = byKind.find(d => d.id === draft.document_id); const sRow = byKind.find(d => d.id !== draft.document_id);
  assert.equal(dRow.status, 'draft'); assert.equal(dRow.public_path, null, 'a draft has no share link');
  assert.equal(dRow.open_path, `/field/proposal?project=${a.projectId}&id=${draft.id}`);
  assert.equal(sRow.status, 'sent'); assert.equal(sRow.public_path, null, 'customer links are hashed and shown once: the job tab holds none');
  assert.equal(sRow.open_path, `/field/proposal?project=${a.projectId}&id=${s.id}`);
  assert.equal('public_token' in sRow && sRow.public_token !== undefined, false);
  const html = await a.b.get(`/field/job?project=${a.projectId}&job=${f.job.id}&tab=estimates`);
  assert.equal(html.statusCode, 200); assert.match(html.body, new RegExp(`/field/proposal\\?project=${a.projectId}&amp;id=${s.id}`)); assert.doesNotMatch(html.body, new RegExp(s.path), 'no working address on the job tab');
  // Crew (jobs.view, no money.view): rows keep kind/status, amounts and share links go.
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  await team.seedDefaultRoles(a.scope);
  await team.setUserRole(a.scope, { user_id: r.insertId, role_id: (await team.listRoles(a.scope)).find(x => x.name === 'Crew').id });
  const crew = createBrowser(app, { cookie: `rh_session=${session(r.insertId, a.workspaceId)}` });
  // BUG-002 (PR #113): the default Crew role is assigned-only, so the job is a 404 until the crew is assigned to it.
  assert.equal((await crew.get(`/field/job?format=json&project=${a.projectId}&job=${f.job.id}&tab=estimates`)).statusCode, 404);
  await team.assign(a.scope, { job_id: f.job.id, user_id: r.insertId, role_label: 'crew' });
  const cr = await crew.get(`/field/job?format=json&project=${a.projectId}&job=${f.job.id}&tab=estimates`);
  assert.equal(cr.statusCode, 200, cr.body);
  for (const d of cr.json().extra.record.estimates || []) { assert.equal(d.total_cents, null); assert.equal(d.public_path, null); }
  assert.doesNotMatch(cr.body, new RegExp(s.token));
});

test('a revoked link cannot sign or decline a proposal: the link is re-checked under the document lock', async () => {
  const a = await tenant('owner-revoke@example.com'); const f = await seedRoofr(a);
  const s = await sendable(a, f);
  const v = visitor();
  const docId = (await proposals.readProposal(a.scope, s.id)).document_id;
  assert.ok(await links.revokeLinks(a.scope, 'document', docId) >= 1, 'the sent link is revoked');
  const sign = await v.post(`/p/${s.token}/sign?format=json`, signBody(s));
  assert.ok([404, 410].includes(sign.statusCode), `sign after revoke: ${sign.statusCode}`);
  const decline = await v.post(`/p/${s.token}/decline?format=json`, { reason: 'x' });
  assert.ok([404, 410].includes(decline.statusCode), `decline after revoke: ${decline.statusCode}`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 0, 'nothing was signed');
  assert.equal((await one('SELECT status FROM field_proposals WHERE id=?', [s.id])).status, 'sent');
});

test('a revoked link cannot sign a change order', async () => {
  const a = await tenant('owner-revoke-co@example.com'); const f = await seedRoofr(a);
  const s = await sendable(a, f);
  const v = visitor(); await v.get(`/p/${s.token}?format=json`);
  assert.equal((await v.post(`/p/${s.token}/sign?format=json`, signBody(s))).statusCode, 200);
  const co = await proposals.createChangeOrder(a.scope, { proposal_id: s.id, description: 'Replace rotten decking found at tear-off.', lines: [{ description: 'Decking sheet', qty: 3, unit: 'each', unit_price: '150.00' }] });
  const sent = await proposals.sendChangeOrder(a.scope, { id: co.id });
  const coTok = sent.public_path.slice(3);
  assert.equal((await v.get(`/c/${coTok}?format=json`)).statusCode, 200, 'the live link opens');
  assert.ok(await links.revokeLinks(a.scope, 'change_order', co.id) >= 1, 'the change-order link is revoked');
  const r = await v.post(`/c/${coTok}/sign?format=json`, { ...SIGNER, signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.ok([404, 410].includes(r.statusCode), `change-order sign after revoke: ${r.statusCode}`);
  assert.equal((await one('SELECT status FROM field_change_orders WHERE id=?', [co.id])).status, 'sent');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_signatures WHERE kind='change_order'")).n), 0, 'nothing was signed');
});

// ---- Roofr lane 1 (migration 256): measure to proposal, no retyping ----
// A second manual measure on the job, same shape as the fixture's. The waste values are test numbers.
async function addMeasure(a, jobId, { squares = 24.6, waste = null, status = 'final' } = {}) {
  const totals = { ...MEASURE_TOTALS, squares, area_sqft: Math.round(squares * 100), by_pitch: [{ pitch: 6, area_sqft: Math.round(squares * 100), squares }] };
  const r = await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy, waste_pct_recommended, revision) VALUES (?,?,?,?,?,?,?,?,?,?,1)',
    [a.workspaceId, a.projectId, jobId, 'manual', status, '[]', '[]', JSON.stringify(totals), 'unverified', waste]);
  return r.insertId;
}
const qtyOf = (p, name, opt = 0) => p.options[opt].lines.find(l => l.name === name)?.qty;

test('waste on a new proposal is typed: the measure recommended % is shown but never applied until asked for (Marcos 11/01), and only roof-area material uses it', async () => {
  const a = await tenant('waste-a@example.com');
  const f = await seedRoofr(a);
  const col = await one("SELECT column_type AS ty, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_proposals' AND column_name='waste_pct'");
  assert.match(col.ty, /decimal\(5,2\)/i); assert.equal(col.n, 'YES');
  // The fixture's measure has no recommended waste: every catalog item keeps its own (shingles 10 %: 24.6 x 1.10 = 27.06 -> 28).
  const plain = await proposals.readProposal(a.scope, (await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id })).id);
  assert.equal(plain.waste_pct, null); assert.equal(qtyOf(plain, 'Architectural shingles'), 28);
  // A measure that recommends 20 % changes nothing on its own: the item keeps its 10 % (the 11/01 walk priced $54.28 low this way).
  const m20 = await addMeasure(a, f.job.id, { waste: 20 });
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: m20 });
  assert.equal(made.waste_pct, null);
  const own = await proposals.readProposal(a.scope, made.id);
  assert.equal(own.waste_pct, null); assert.equal(own.measure_waste_pct, 20, 'still shown as a reference');
  assert.equal(qtyOf(own, 'Architectural shingles'), 28);
  // Asked for: shingles 24.6 x 1.20 = 29.52 -> 30. Labor (also squares), drip edge (eaves) and the dump fee do not take it.
  const p = await proposals.readProposal(a.scope, (await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: m20, waste_pct: 'recommended' })).id);
  assert.equal(p.waste_pct, 20); assert.equal(qtyOf(p, 'Architectural shingles'), 30);
  assert.equal(qtyOf(p, 'Install labor'), 25, 'labor is not roof waste'); assert.equal(qtyOf(p, 'Drip edge 10 ft'), 12); assert.equal(qtyOf(p, 'Dump fee'), 1);
  // A typed waste on create wins over the measure's.
  const typed = await proposals.readProposal(a.scope, (await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: m20, waste_pct: '0' })).id);
  assert.equal(typed.waste_pct, 0); assert.equal(qtyOf(typed, 'Architectural shingles'), 25, '24.6 sq with no waste');
});

test('updateProposal: override the waste, clear it back to each item own, use the measure recommended; out-of-range refused; the order template reads the proposal waste', async () => {
  const a = await tenant('waste-b@example.com');
  const f = await seedRoofr(a);
  const m20 = await addMeasure(a, f.job.id, { waste: 20 });
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: m20 });
  let rev = 1;
  const upd = async (input) => { const r = await proposals.updateProposal(a.scope, { id: made.id, revision: rev, ...input }); rev = r.revision; return proposals.readProposal(a.scope, made.id); };
  let p = await upd({ waste_pct: '0' });
  assert.equal(p.waste_pct, 0); assert.equal(qtyOf(p, 'Architectural shingles'), 25);
  p = await upd({ waste_pct: '' });
  assert.equal(p.waste_pct, null); assert.equal(qtyOf(p, 'Architectural shingles'), 28, 'cleared: the item own 10 % again');
  p = await upd({ waste_recommended: '1' });
  assert.equal(p.waste_pct, 20); assert.equal(qtyOf(p, 'Architectural shingles'), 30);
  p = await upd({ waste_pct: '5' });
  p = await upd({ waste_pct: 'recommended' });
  assert.equal(p.waste_pct, 20);
  p = await upd({ discount: '10.00' });
  assert.equal(p.waste_pct, 20, 'saving something else keeps the waste');
  for (const bad of ['101', '-1', 'abc']) await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: rev, waste_pct: bad }), { statusCode: 400 }, bad);
  assert.equal((await one('SELECT revision FROM field_proposals WHERE id=?', [made.id])).revision, rev, 'a refused save changes nothing');
  // The material order template defaults to the waste the proposal was priced with, not only the measure's recommendation.
  const orders = await import('../src/field/order.js');
  assert.equal(await orders.measureWaste(a.scope, { ...p, waste_pct: 12.5 }), 12.5);
  assert.equal(await orders.measureWaste(a.scope, { ...p, waste_pct: null }), 20, 'no proposal waste: the measure recommendation, as before');
});

test('switch the measure on a draft proposal: totals re-frozen, repriced, waste stays as typed, other jobs refused, sent proposals frozen, blank detaches', async () => {
  const a = await tenant('switch-a@example.com');
  const f = await seedRoofr(a);
  const m30 = await addMeasure(a, f.job.id, { squares: 30, waste: 8 });
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const before = await proposals.readProposal(a.scope, made.id);
  assert.equal(before.measure_id, f.measure_id); assert.equal(before.measure_totals.squares, 24.6);
  const r = await proposals.updateProposal(a.scope, { confirm_replace: '1', id: made.id, revision: 1, measure_id: String(m30) });
  assert.equal(r.measure_id, m30); assert.equal(r.waste_pct, null, 'a new measure never sets the waste');
  const p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.measure_id, m30); assert.equal(p.measure_totals.squares, 30, 'measure_totals re-frozen from the new measure');
  assert.equal(p.waste_pct, null);
  assert.equal(qtyOf(p, 'Architectural shingles'), 33, '30 x the item own 1.10 = 33');
  assert.equal(qtyOf(p, 'Install labor'), 30, 'labor follows the new squares');
  assert.equal(p.attach_report, true);
  assert.ok((await logOf(f.job.id, 'proposal')).some(l => l.said.includes(`now uses measure #${m30} (was #${f.measure_id})`)), 'logged on the job');
  // Saving the same measure again does not re-freeze or change the waste the user set.
  await proposals.updateProposal(a.scope, { id: made.id, revision: 2, waste_pct: '15' });
  const again = await proposals.updateProposal(a.scope, { confirm_replace: '1', id: made.id, revision: 3, measure_id: String(m30) });
  assert.equal(again.waste_pct, 15);
  // Another job's measure, an unknown one, and another workspace's are refused.
  const other = await field.createJobTx(a.scope, { customer_name: 'Other Roof' });
  const foreign = await addMeasure(a, other.id);
  await assert.rejects(proposals.updateProposal(a.scope, { confirm_replace: '1', id: made.id, revision: 4, measure_id: String(foreign) }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /another job/); return true; });
  await assert.rejects(proposals.updateProposal(a.scope, { confirm_replace: '1', id: made.id, revision: 4, measure_id: '999999' }), { statusCode: 404 });
  const b = await tenant('switch-b@example.com');
  const bf = await seedRoofr(b);
  await assert.rejects(proposals.updateProposal(a.scope, { confirm_replace: '1', id: made.id, revision: 4, measure_id: String(bf.measure_id) }), { statusCode: 404 }, 'a measure of another workspace is not found');
  // Blank detaches the measure: no totals, nothing to attach.
  const none = await proposals.updateProposal(a.scope, { confirm_replace: '1', id: made.id, revision: 4, measure_id: '' });
  assert.equal(none.measure_id, null);
  const bare = await proposals.readProposal(a.scope, made.id);
  assert.equal(bare.measure_totals, null); assert.equal(bare.attach_report, false);
  // Sent proposals are frozen: no switch.
  await q("UPDATE field_proposals SET status='sent' WHERE id=?", [made.id]);
  await assert.rejects(proposals.updateProposal(a.scope, { confirm_replace: '1', id: made.id, revision: none.revision, measure_id: String(m30) }), { statusCode: 409 });
  assert.equal((await one('SELECT measure_id FROM field_proposals WHERE id=?', [made.id])).measure_id, null);
});
