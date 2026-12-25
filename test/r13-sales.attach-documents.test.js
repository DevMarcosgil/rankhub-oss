// test/r13-sales.attach-documents.test.js — r13 Roofr #46 (2026-10-06): attach a File Manager document (/field/documents)
// to a draft proposal through the r12 attachment checks (starts with %PDF-, loads with pdf-lib, 20 MB, 5 per proposal);
// the attachment pages are inside the PDF whose hash the customer signs. Synthetic data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-attdoc-'));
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
const documents = await import('../src/field/documents.js');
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
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, b, act, must };
}
async function pdfOf(pages) { const d = await PDFDocument.create(); for (let i = 0; i < pages; i++) d.addPage([200, 200]); return Buffer.from(await d.save()); }
const upload = (scope, jobId, filename, buffer, mimetype) => documents.uploadDocument(scope, { job_id: jobId, file: { upload: true, filename, mimetype, buffer } });
const stored = rel => fs.readFileSync(path.join(process.env.FILE_STORAGE_DIR, rel));
const pagesOf = async bytes => (await PDFDocument.load(bytes)).getPageCount();

test('File Manager PDF into a draft proposal: same checks as an upload (non-PDF and over-limit refused with the reason), 5 at most, other job refused, inside the signed hash', async () => {
  const a = await tenant('attdoc-owner@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const two = await pdfOf(2);
  const spec = (await upload(a.scope, f.job.id, 'Warranty booklet.pdf', two, 'application/pdf')).ids[0];
  const note = (await upload(a.scope, f.job.id, 'notes.txt', Buffer.from('plain text, not a PDF'), 'text/plain')).ids[0];
  const fake = (await upload(a.scope, f.job.id, 'renamed.pdf', Buffer.from('GIF89a this is not a pdf at all'), 'application/pdf')).ids[0];
  const other = await a.must('board', { action: 'create', customer_name: 'Other Job', address: '1 Elsewhere' });
  const elsewhere = (await upload(a.scope, other.id, 'Other job plan.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  const projectLevel = (await upload(a.scope, null, 'Company brochure.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  // An over-limit document (21 MB recorded; the limit is 20 MB since L5 RX-w3-27) is refused before any byte is read.
  await q('UPDATE field_documents SET size_bytes=? WHERE id=?', [21 * 1048576, projectLevel]);

  const post = (document_id) => a.act('proposal', { action: 'attach-document', id: made.id, document_id });
  for (const [id, code, re] of [[note, 400, /does not start with %PDF-/], [fake, 400, /does not start with %PDF-/], [projectLevel, 413, /20 MB or less/], [elsewhere, 400, /another job/], [999999, 404, /Document not found/]]) {
    const r = await post(id);
    assert.equal(r.statusCode, code, `${id}: ${r.body}`); assert.match(r.json().error || r.body, re);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_proposal_attachments')).n), 0, 'refusals store nothing');

  const ok1 = await a.must('proposal', { action: 'attach-document', id: made.id, document_id: spec });
  assert.deepEqual([ok1.filename, ok1.pages, ok1.document_id], ['Warranty booklet.pdf', 2, spec]);
  const row = await one('SELECT document_id, sha256 FROM field_proposal_attachments WHERE id=?', [ok1.id]);
  assert.equal(Number(row.document_id), spec); assert.equal(row.sha256, crypto.createHash('sha256').update(two).digest('hex'));
  const page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /From the File Manager/); assert.match(page.body, /Warranty booklet\.pdf/);
  for (let i = 0; i < 4; i++) await proposals.attachDocument(a.scope, { id: made.id, document_id: spec });
  const sixth = await post(spec);
  assert.equal(sixth.statusCode, 400); assert.match(sixth.json().error, /at most 5 attachments/);
  assert.doesNotMatch((await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body, /From the File Manager/, 'full: no attach form');

  // Keep one attachment, send: the stored PDF (whose hash the customer signs) holds its pages.
  for (const att of (await proposals.listAttachments(a.scope, made.id)).slice(1)) await proposals.removeAttachment(a.scope, { id: made.id, attachment_id: att.id });
  const plain = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const plainSent = await proposals.sendProposal(a.scope, { id: plain.id, revision: 1 });
  const p = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const bytes = stored(sent.pdf_path);
  assert.equal(sent.pdf_sha256, crypto.createHash('sha256').update(bytes).digest('hex'), 'the signed hash is the hash of the PDF with the attachment');
  assert.equal(await pagesOf(bytes), (await pagesOf(stored(plainSent.pdf_path))) + 2);
  const r = await createBrowser(app).post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  const late = await post(spec);
  assert.equal(late.statusCode, 409, 'a sent proposal is frozen');
  // Another tenant can attach neither this document nor to this proposal.
  const b = await tenant('attdoc-other@example.com');
  await assert.rejects(proposals.attachDocument(b.scope, { id: made.id, document_id: spec }), { statusCode: 404 });
});
