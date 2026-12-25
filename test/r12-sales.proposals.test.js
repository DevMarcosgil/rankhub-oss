// test/r12-sales.proposals.test.js — r12 BQ-28 (2026-10-06): proposal builder upgrades. Per-square pricing without a
// catalog item (23.4 sq x $425 = $9,945.00, tax applied once, carried into the signed total), a co-signer (first
// signature = partially_signed, the second completes; one audit row per signer; the Drive mirror is queued only on
// completion), PDF attachments (magic bytes, size cap, pages appended, listed on /p), photo markup (annotated thumbs in
// the PDF) and "save as template". Same harness as test/field.proposals.test.js. Synthetic data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r12-prop-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const templates = await import('../src/field/templates.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
const visitor = () => createBrowser(app);
const JPEG_1PX = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxD/2Q==', 'base64');
async function pdfOf(pages) { const d = await PDFDocument.create(); for (let i = 0; i < pages; i++) d.addPage([200, 200]); return Buffer.from(await d.save()); }
const pagesOf = async (bytes) => (await PDFDocument.load(bytes)).getPageCount();
const stored = rel => fs.readFileSync(path.join(process.env.FILE_STORAGE_DIR, rel));

test('BQ-28 per square: 23.4 sq x $425 = $9,945.00 on an option with no catalog item; tax applied once; carried into the signed total and the job price', async () => {
  const a = await tenant('ps-owner@example.com');
  const f = await seedRoofr(a, { squares: '23.4' });
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id }); // no measure: the job's 23.4 squares
  assert.equal((await proposals.readProposal(a.scope, made.id)).options[0].ready, false, 'without a measure the catalog option is not priced');
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: 1, per_sq_good: '-5' }), { statusCode: 400 });
  await assert.rejects(proposals.updateProposal(a.scope, { id: made.id, revision: 1, per_sq: { platinum: '400' } }), { statusCode: 400 });
  await proposals.updateProposal(a.scope, { id: made.id, revision: 1, per_sq_good: '425', per_sq_better: '475.00', per_sq_best: '$525', tax_pct: '6' });
  let p = await proposals.readProposal(a.scope, made.id);
  const good = p.options[0];
  assert.deepEqual([good.pricing, good.ready, good.per_sq_cents, good.per_sq_squares, good.subtotal_cents], ['per_sq', true, 42500, 23.4, 994500]);
  assert.deepEqual(good.lines.map(l => [l.catalog_id, l.qty, l.unit, l.unit_price_cents, l.line_total_cents]), [[null, 23.4, 'sq', 42500, 994500]]);
  assert.equal(good.tax_cents, Math.round(994500 * 0.06), 'sales tax once, on $9,945.00'); assert.equal(good.total_cents, 994500 + 59670);
  assert.equal(good.margin_bp, null, 'no catalog cost, so no margin (never 100%)'); assert.equal(good.below_min_margin, false);
  assert.deepEqual(p.per_sq, { good: 42500, better: 47500, best: 52500 });
  // The staff page shows it; the JSON summary too.
  const page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /\$425\.00 per square × 23\.4 sq/); assert.match(page.body, /name="per_sq_good" inputmode="decimal" placeholder="0.00" value="425.00"/);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const v = visitor();
  const pub = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.equal(pub.options[0].total_cents, 1054170); assert.equal(pub.options[0].lines[0].line_total_cents, 994500);
  const r = await v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().total_cents, 1054170);
  assert.equal(Number((await one('SELECT price_cents FROM field_jobs WHERE id=?', [f.job.id])).price_cents), 1054170, 'signed total carried to the job');
  const doc = await one('SELECT subtotal_cents, tax_cents, total_cents FROM crm_documents WHERE id=?', [p.document_id]);
  assert.deepEqual([Number(doc.subtotal_cents), Number(doc.tax_cents), Number(doc.total_cents)], [994500, 59670, 1054170]);
  // Clearing the price per square goes back to the template pricing.
  const again = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  await proposals.updateProposal(a.scope, { id: again.id, revision: 1, per_sq_good: '425' });
  assert.equal((await proposals.readProposal(a.scope, again.id)).options[0].per_sq_squares, 24.6, 'the attached measure wins over the job squares');
  await proposals.updateProposal(a.scope, { id: again.id, revision: 2, per_sq_good: '' });
  p = await proposals.readProposal(a.scope, again.id);
  assert.equal(p.per_sq, null); assert.equal(p.options[0].pricing, 'markup'); assert.equal(p.options[0].total_cents, 905805);
});

async function sendable(a, f, edits = {}) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  let rev = 1;
  if (Object.keys(edits).length) rev = (await proposals.updateProposal(a.scope, { id: made.id, revision: 1, ...edits })).revision;
  return { made, rev };
}

test('BQ-28 co-signer: first signature = partially_signed (nothing else moves); same name refused; second completes; one audit row per signer; Drive mirror queued only on completion', async () => {
  const a = await tenant('cs-owner@example.com'); const f = await seedRoofr(a);
  const { made, rev } = await sendable(a, f, { cosigner_name: 'Robin Example', cosigner_email: 'robin@example.com' });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: rev });
  const v = visitor();
  let j = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.deepEqual(j.cosigner, { name: 'Robin Example' });
  const sign = (extra) => v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256, ip: 'ignored', ...extra });
  let r = await sign({});
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().status, 'partially_signed'); assert.equal(r.json().waiting_for, 'Robin Example');
  let p = await proposals.readProposal(a.scope, made.id);
  assert.deepEqual([p.status, p.chosen_option, p.can_sign, !!p.partially_signed_at, p.signed_at], ['partially_signed', 'good', true, true, null]);
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [f.job.id])).status, 'Needs Bid', 'the job does not move on the first signature');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_bids WHERE job_id=?', [f.job.id])).n), 0);
  assert.equal(p.signed_pdf_path, null);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='field/proposal-mirror'")).n), 0, 'no Drive copy queued yet');
  const html = await v.get(sent.public_path);
  assert.match(html.body, /Waiting for the co-signer/); assert.match(html.body, /Sign this proposal as the co-signer/);
  assert.doesNotMatch(html.body, /name="option" value="better"/, 'the co-signer cannot pick another option');
  r = await sign({ name: 'pat example' }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /own name/);
  r = await sign({ name: 'Robin Example', option: 'best' }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /same option/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 1, 'refused attempts store nothing');
  r = await sign({ name: 'Robin Example', email: 'robin@example.com', option: '' });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().status, 'signed'); assert.equal(r.json().total_cents, 905805);
  p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.status, 'signed'); assert.ok(p.cosignature_id); assert.equal(p.signatures.length, 2);
  assert.deepEqual(p.signatures.map(s => [s.signer_name, s.sha256]), [['Pat Example', sent.pdf_sha256], ['Robin Example', sent.pdf_sha256]], 'one audit row per signer on the same document hash');
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [f.job.id])).status, 'Sold');
  assert.match((await q("SELECT said FROM field_log WHERE job_id=? AND kind='proposal' ORDER BY id", [f.job.id])).map(x => x.said).join('\n'), /waiting for the co-signer \(Robin Example\)[\s\S]*Signed: Good \$9,058\.05 by Pat Example and Robin Example/);
  for (let i = 0; i < 40 && !p.signed_pdf_path; i++) { await new Promise(res => setTimeout(res, 50)); p = await proposals.readProposal(a.scope, made.id); }
  const signedBytes = stored(p.signed_pdf_path);
  assert.equal(await pagesOf(signedBytes), await pagesOf(stored(p.pdf_path)) + 2, 'two signature pages (signer + co-signer)');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='field/proposal-mirror'")).n), 1, 'Drive copy queued once, on completion (the job itself checks the per-project opt-in)');
  j = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.deepEqual(j.signers.map(s => s.name), ['Pat Example', 'Robin Example']);
  r = await sign({ name: 'Third Person' }); assert.equal(r.statusCode, 409);
  // Without a co-signer the old one-signature flow is unchanged.
  const s2 = await sendable(a, f);
  const sent2 = await proposals.sendProposal(a.scope, { id: s2.made.id, revision: s2.rev });
  r = await v.post(`${sent2.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent2.pdf_sha256 });
  assert.equal(r.json().status, 'signed');
});

test('BQ-28 attachments: PDF only by magic bytes, size cap, count cap, draft only; pages appended to the proposal PDF; listed and downloadable on /p', async () => {
  const a = await tenant('at-owner@example.com'); const f = await seedRoofr(a);
  const { made, rev } = await sendable(a, f);
  const two = await pdfOf(2);
  const post = (payload) => a.act('proposal', { action: 'add-attachment', id: made.id, ...payload });
  let r = await post({ data: JPEG_1PX.toString('base64'), filename: 'spec.pdf' });
  assert.equal(r.statusCode, 400); assert.match(r.json().error, /Only PDF/);
  r = await post({ data: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(proposals.MAX_ATTACHMENT_BYTES)]).toString('base64'), filename: 'big.pdf' });
  assert.equal(r.statusCode, 413);
  r = await post({ data: Buffer.from('%PDF-1.4 not really a pdf').toString('base64'), filename: 'broken.pdf' });
  assert.equal(r.statusCode, 400); assert.match(r.json().error, /could not be read/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_proposal_attachments')).n), 0, 'refusals store nothing');
  r = await post({ data: two.toString('base64'), filename: 'Shingle spec sheet' });
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual([r.json().result.filename, r.json().result.pages], ['Shingle spec sheet.pdf', 2]);
  const att = await proposals.listAttachments(a.scope, made.id);
  assert.equal(att.length, 1); assert.equal(stored(att[0].storage_path).equals(two), true);
  const page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.match(page.body, /enctype="multipart\/form-data"/); assert.match(page.body, /Shingle spec sheet\.pdf/);
  const p0 = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p0.revision });
  const withAtt = stored((await proposals.readProposal(a.scope, made.id)).pdf_path);
  const plain = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const plainSent = await proposals.sendProposal(a.scope, { id: plain.id, revision: 1 });
  assert.equal(await pagesOf(withAtt), await pagesOf(stored((await proposals.readProposal(a.scope, plain.id)).pdf_path)) + 2, 'the attachment pages are in the PDF the customer signs');
  assert.ok(plainSent.pdf_sha256 !== sent.pdf_sha256);
  r = await post({ data: two.toString('base64'), filename: 'late.pdf' }); assert.equal(r.statusCode, 409, 'frozen after send');
  const v = visitor();
  const j = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.deepEqual(j.attachments.map(x => [x.n, x.filename, x.pages]), [[1, 'Shingle spec sheet.pdf', 2]]);
  assert.ok(!JSON.stringify(j).includes(att[0].storage_path), 'the storage path never reaches the customer');
  const html = await v.get(sent.public_path); assert.match(html.body, /Attached documents/);
  const dl = await v.get(`${sent.public_path}/attachments/1.pdf`); assert.equal(dl.statusCode, 200); assert.equal(dl.rawPayload.equals(two), true);
  assert.equal((await v.get(`${sent.public_path}/attachments/2.pdf`)).statusCode, 404);
  assert.notEqual((await v.get(`${sent.public_path}/attachments/x.pdf`)).statusCode, 200, 'not a public path (login redirect)');
  // count cap + remove on a draft
  const d = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id });
  for (let i = 0; i < proposals.MAX_ATTACHMENTS; i++) await proposals.addAttachment(a.scope, { id: d.id, data: two.toString('base64'), filename: `f${i}.pdf` });
  await assert.rejects(proposals.addAttachment(a.scope, { id: d.id, data: two.toString('base64') }), { statusCode: 400 });
  const first = (await proposals.listAttachments(a.scope, d.id))[0];
  assert.equal((await proposals.removeAttachment(a.scope, { id: d.id, attachment_id: first.id })).removed, true);
  assert.equal((await proposals.listAttachments(a.scope, d.id)).length, proposals.MAX_ATTACHMENTS - 1);
  const other = await tenant('at-other@example.com');
  await assert.rejects(proposals.addAttachment(other.scope, { id: d.id, data: two.toString('base64') }), { statusCode: 404 }, 'tenant-scoped');
});

test('BQ-28 review: an attachment named with en dash, curly quotes, emoji or Latin-1 downloads (200) with an ASCII filename and an RFC 5987 filename*', async () => {
  const a = await tenant('at-utf8@example.com'); const f = await seedRoofr(a);
  const { made } = await sendable(a, f);
  const one1 = await pdfOf(1);
  const names = ['Roof plan – north “wing” \u{1F3E0}.pdf', 'Café ‘spec’ — v2.pdf', 'Plain-name.pdf', '屋根.pdf'];
  for (const filename of names) await proposals.addAttachment(a.scope, { id: made.id, data: one1.toString('base64'), filename });
  const p0 = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p0.revision });
  const v = visitor();
  assert.deepEqual((await v.get(`${sent.public_path}?format=json`)).json().attachments.map(x => x.filename), names, 'stored and listed exactly as uploaded');
  for (const [i, name] of names.entries()) {
    const dl = await v.get(`${sent.public_path}/attachments/${i + 1}.pdf`);
    assert.equal(dl.statusCode, 200, `${name}: ${dl.body?.slice?.(0, 200)}`);
    assert.equal(dl.rawPayload.equals(one1), true);
    const cd = dl.headers['content-disposition'];
    assert.ok(/^[\x20-\x7e]+$/.test(cd), `header is plain ASCII: ${cd}`);
    const m = /^inline; filename="([^"]+)"; filename\*=UTF-8''([A-Za-z0-9!#$&+.^_`|~%-]+)$/.exec(cd);
    assert.ok(m, `inline + ASCII fallback + RFC 5987 filename*: ${cd}`);
    assert.equal(decodeURIComponent(m[2]), name, 'filename* carries the exact name');
    assert.ok(m[1].endsWith('.pdf') && !/[\u0080-￿]/.test(m[1]), `fallback is ASCII: ${m[1]}`);
  }
  const cd1 = (await v.get(`${sent.public_path}/attachments/1.pdf`)).headers['content-disposition'];
  assert.match(cd1, /filename="Roof plan - north 'wing' _\.pdf"/, 'look-alikes map to ASCII, the rest to _');
  const cd2 = (await v.get(`${sent.public_path}/attachments/2.pdf`)).headers['content-disposition'];
  assert.match(cd2, /filename="Cafe 'spec' - v2\.pdf"/);
  const cd3 = (await v.get(`${sent.public_path}/attachments/3.pdf`)).headers['content-disposition'];
  assert.equal(cd3, `inline; filename="Plain-name.pdf"; filename*=UTF-8''Plain-name.pdf`);
  // The proposal PDF itself goes through the same builder.
  const pdfRes = await v.get(`${sent.public_path}/proposal.pdf`);
  assert.equal(pdfRes.statusCode, 200);
  assert.match(pdfRes.headers['content-disposition'], /^inline; filename="Proposal-[^"]+\.pdf"; filename\*=UTF-8''Proposal-/);
});

test('BQ-28 photo markup: an annotated photo goes into the PDF with its markup (switchable); extra photos get a Photos page', async () => {
  const a = await tenant('pm-owner@example.com'); const f = await seedRoofr(a);
  const marked = Buffer.concat([JPEG_1PX.subarray(0, 2), JPEG_1PX.subarray(2)]);
  const ins = (annotated) => q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, thumb, annotated_thumb, caption) VALUES (?,?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, f.job.id, crypto.randomUUID(), 'damage', JPEG_1PX, annotated, 'Hail hit']);
  const p1 = (await ins(marked)).insertId; const p2 = (await ins(null)).insertId;
  const { made, rev } = await sendable(a, f, { photo_ids: `${p1},${p2}` });
  let view = await proposals.readProposal(a.scope, made.id);
  assert.equal(view.photo_markup, true, 'on by default');
  let photos = await proposals.photosFor(a.scope, view);
  assert.deepEqual(photos.map(x => x.marked_up), [true, false], 'only the annotated photo is drawn on');
  await proposals.updateProposal(a.scope, { id: made.id, revision: rev, photo_markup: '0' });
  view = await proposals.readProposal(a.scope, made.id);
  assert.equal(view.photo_markup, false);
  assert.deepEqual((await proposals.photosFor(a.scope, view)).map(x => x.marked_up), [false, false]);
  await proposals.updateProposal(a.scope, { id: made.id, revision: view.revision, photo_markup: '1' });
  view = await proposals.readProposal(a.scope, made.id);
  const pdf = await import('../src/field/pdf.js');
  photos = await proposals.photosFor(a.scope, view);
  const withPhotos = await pdf.proposalPdf(view, { at: new Date('2026-10-06T12:00:00Z'), photos });
  const coverOnly = await pdf.proposalPdf(view, { at: new Date('2026-10-06T12:00:00Z'), photos: photos.slice(0, 1) });
  assert.equal(await pagesOf(withPhotos), await pagesOf(coverOnly) + 1, 'a Photos page for the photos after the cover');
  const page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.match(page.body, /name="photo_markup" value="1" checked/);
});

test('BQ-28 save as template: a new field_templates row with the template items and rates; untouched texts keep their merge tags; edited texts are kept; per-square options are named', async () => {
  const a = await tenant('st-owner@example.com'); const f = await seedRoofr(a);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  await proposals.updateProposal(a.scope, { id: made.id, revision: 1, terms: 'Net 15 after completion.', per_sq_best: '600' });
  const r = await a.must('proposal', { action: 'save-as-template', id: made.id, name: 'Asphalt reroof v2' });
  assert.equal(r.name, 'Asphalt reroof v2'); assert.deepEqual(r.per_sq_not_saved, ['best']);
  const src = await templates.readProposalTemplate(a.scope, f.template_id);
  const t = await templates.readProposalTemplate(a.scope, r.template_id);
  assert.equal(t.intro, src.intro, 'untouched intro keeps {{first_name}} and the other tags'); assert.match(t.intro, /\{\{first_name\}\}/);
  assert.equal(t.terms, 'Net 15 after completion.', 'edited text is saved as typed');
  assert.deepEqual(t.items.map(i => [i.option, i.catalog_id, i.qty_override]), src.items.map(i => [i.option, i.catalog_id, i.qty_override]));
  assert.deepEqual(['good', 'better', 'best'].map(k => [t.options[k].pricing, t.options[k].rate_bp]), ['good', 'better', 'best'].map(k => [src.options[k].pricing, src.options[k].rate_bp]));
  assert.equal(t.min_margin_bp, src.min_margin_bp);
  const fromNew = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: r.template_id, measure_id: f.measure_id });
  assert.equal((await proposals.readProposal(a.scope, fromNew.id)).options[0].total_cents, 905805, 'the saved template prices the same');
  const crew = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,'x','Viewer','member',NOW())", [a.workspaceId, 'st-view@example.com']);
  const team = await import('../src/field/team.js');
  const role = await team.createRole(a.scope, { name: 'Viewer', permissions: ['jobs.view', 'money.view'] });
  await team.setUserRole(a.scope, { user_id: crew.insertId, role_id: role.id });
  const vb = createBrowser(app, { cookie: `rh_session=${session(crew.insertId, a.workspaceId)}` });
  const denied = await vb.post(`/field/proposal?format=json&project=${a.projectId}`, { action: 'save-as-template', id: made.id });
  assert.equal(denied.statusCode, 403, 'money.edit required');
});

test('BQ-28 attachments on a phone: a long unbroken PDF file name wraps on /p at 390px (no sideways scroll)', async () => {
  const a = await tenant('at-phone@example.com'); const f = await seedRoofr(a);
  const { made } = await sendable(a, f);
  const longName = 'Owens_Corning_Duration_Shingle_Specification_And_Limited_Warranty_Document_For_Residential_Roof_Replacement_Rev2026';
  await proposals.addAttachment(a.scope, { id: made.id, data: (await pdfOf(1)).toString('base64'), filename: longName });
  const p0 = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p0.revision });
  const html = (await visitor().get(sent.public_path)).body;
  const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
  assert.ok(fs.existsSync(DEFAULT_CHROME), `Chrome is needed for the 390px check (${DEFAULT_CHROME})`);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    const m = await phone.open(base + sent.public_path);
    assert.equal(m.overflow, false, `page scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
    assert.deepEqual(m.offenders, []);
  } finally { await phone.close(); }
  // The link carries a class whose rule breaks anywhere, so the name wraps instead of widening the card.
  assert.match(html, new RegExp(`<a class="att-link" href="[^"]+/attachments/1\\.pdf">${longName}\\.pdf</a>`));
  assert.match(html, /\.prop \.att-link \{[^}]*overflow-wrap: anywhere;[^}]*word-break: break-word;/);
});
