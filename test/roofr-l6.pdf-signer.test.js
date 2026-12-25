// test/roofr-l6.pdf-signer.test.js - Roofr L6 PDF Signer (RX-w3-42, 43, 44; migration 502). A signing template from a
// PDF in Documents with fields at coordinates; "use on a job" prints the job fields; signing through the existing
// signing link stamps a signed copy. Outbound calls are refused; nothing is emailed or texted. Fake names only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORAGE = path.join(os.tmpdir(), `rh-pdfsign-test-${process.pid}`);
process.env.FILE_STORAGE_DIR = STORAGE;
delete process.env.FILE_DRIVE_PARENT_ID;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');
const docs = await import('../src/field/documents.js');
const field = await import('../src/field/store.js');
const signing = await import('../src/field/doc-signing.js');
const signer = await import('../src/field/pdf-signer.js');

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const outbound = [];
const realFetch = globalThis.fetch;
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error('outbound refused'); }; });
after(async () => { globalThis.fetch = realFetch; await app?.close(); await closePool(); await fs.rm(STORAGE, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); outbound.length = 0; docs.deps.http = async (url) => { outbound.push(String(url)); throw new Error('drive refused'); }; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const post = async (payload) => { const r = await b.post(`/field/documents?format=json&project=${projectId}`, payload); return r; };
  const get = async () => { const r = await b.get(`/field/documents?format=json&project=${projectId}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const html = async () => { const r = await b.get(`/field/documents?project=${projectId}`); assert.equal(r.statusCode, 200); return r.body; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, post, get, html };
}
async function samplePdf(pages = 2) {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i++) pdf.addPage([612, 792]);
  return Buffer.from(await pdf.save());
}
const upload = async (t, buffer, name = 'Authorization.pdf') => (await docs.uploadDocument(t.scope, { file: { upload: true, filename: name, mimetype: 'application/pdf', buffer } })).ids[0];
const rejects = (p, status, re) => assert.rejects(p, (e) => { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return true; });

test('parseFields: lines and JSON, defaults, page and job-field checks; fieldsText round-trips', () => {
  const f = signer.parseFields('merge 1 72 700 customer.name\nsignature 1 72 120 200 50\n# a note\ninitials 2 500 60 Buyer\ndate_signed 1 300 125', { pages: 2 });
  assert.deepEqual(f.map(x => [x.type, x.page, x.w, x.h, x.key || x.label || '']), [['merge', 1, 220, 14, 'customer.name'], ['signature', 1, 200, 50, ''], ['initials', 2, 60, 24, 'Buyer'], ['date_signed', 1, 110, 16, '']]);
  assert.deepEqual(signer.parseFields(signer.fieldsText(f), { pages: 2 }), f);
  assert.deepEqual(signer.parseFields(JSON.stringify([{ type: 'checkbox', page: 1, x: 10, y: 10 }])).map(x => x.type), ['checkbox']);
  assert.throws(() => signer.parseFields('signature 3 1 1', { pages: 2 }), /has 2 pages/);
  assert.throws(() => signer.parseFields('merge 1 1 1 job.secret\nsignature 1 1 1'), /needs a job field/);
  assert.throws(() => signer.parseFields('merge 1 1 1 job.code'), /at least one signer field/);
  assert.throws(() => signer.parseFields('stamp 1 1 1'), /type must be/);
  assert.equal(signer.initialsOf('Ada B. Lovelace'), 'ABL');
});

test('template from a PDF in Documents, used on a job, signed through the link: a stamped signed copy is saved; nothing is sent', async () => {
  const a = await tenant('pdf-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Lee Example', customer_email: 'lee@example.com', address: '12 Elm St' });
  const src = await upload(a, await samplePdf(2));
  const r = await a.post({ action: 'sign-template-save', name: 'Work authorization', document_id: String(src), fields: 'merge 1 72 700 customer.name\nmerge 1 72 680 job.address\nsignature 1 72 120\ninitials 2 500 60\ndate_signed 1 300 125\ncheckbox 2 50 50 Agree' });
  assert.equal(r.statusCode, 200, r.body);
  const page = await a.get();
  assert.equal(page.extra.sign_templates.length, 1);
  const t = page.extra.sign_templates[0];
  assert.equal(t.page_count, 2); assert.equal(t.fields.length, 6);
  const body = await a.html();
  assert.match(body, /PDF Signer/); assert.match(body, /Use on this job/); assert.match(body, /merge 1 72 700 220 14 customer\.name/);
  const used = await signer.useOnJob(a.scope, { template_id: t.id, job_id: job.id });
  const [prepared] = await q('SELECT * FROM field_documents WHERE id=?', [used.document_id]);
  assert.equal(Number(prepared.job_id), Number(job.id)); assert.equal(prepared.mime, 'application/pdf');
  const preparedBytes = await docs.documentBytes(prepared);
  assert.ok(preparedBytes.length > (await samplePdf(2)).length, 'job fields were printed');
  assert.equal((await PDFDocument.load(preparedBytes)).getPageCount(), 2);
  const req = await signing.requestSignature(a.scope, { document_id: used.document_id, signer_name: 'Lee Example' });
  const signed = await signing.signPublic(req.token, { agree: '1', typed_name: 'Lee Example', png: PNG_1PX });
  assert.ok(signed.signed_document_id, 'a signed copy was saved');
  const [copy] = await q('SELECT * FROM field_documents WHERE id=?', [signed.signed_document_id]);
  assert.match(copy.name, /\(signed\)\.pdf$/); assert.equal(Number(copy.job_id), Number(job.id));
  const copyBytes = await docs.documentBytes(copy);
  assert.notEqual(copy.sha256, prepared.sha256);
  assert.equal((await PDFDocument.load(copyBytes)).getPageCount(), 2);
  assert.equal(outbound.length, 0, 'no outbound call');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_messages'))[0].n), 0);
});

test('refusals: a non-PDF, another workspace, an archived template; a plain document signs with no copy', async () => {
  const a = await tenant('pdf-b@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Ana Example' });
  const txt = (await docs.uploadDocument(a.scope, { file: { upload: true, filename: 'note.txt', mimetype: 'text/plain', buffer: Buffer.from('hi') } })).ids[0];
  await rejects(signer.saveSignTemplate(a.scope, { name: 'X', document_id: txt, fields: 'signature 1 1 1' }), 400, /Pick a PDF/);
  const src = await upload(a, await samplePdf(1));
  const t = await signer.saveSignTemplate(a.scope, { name: 'One page', document_id: src, fields: 'signature 1 72 120' });
  const b = await tenant('pdf-c@example.com');
  await rejects(signer.useOnJob(b.scope, { template_id: t.id, job_id: job.id }), 404);
  await signer.archiveSignTemplate(a.scope, { template_id: t.id });
  await rejects(signer.useOnJob(a.scope, { template_id: t.id, job_id: job.id }), 409, /archived/);
  const plain = await signing.signAsMe(a.scope, { document_id: src, agree: '1', typed_name: 'Owner Example', png: PNG_1PX });
  assert.equal(plain.signed_document_id, null);
});

test('the signed-copy layout update names the request scope', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/field/pdf-signer.js', import.meta.url), 'utf8');
  const hit = src.match(/UPDATE field_pdf_sign_layouts SET signed_document_id=\? WHERE[^'`]*/);
  assert.ok(hit, 'expected a field_pdf_sign_layouts signed_document_id update');
  assert.match(hit[0], /workspace_id|project_id/, 'the update must carry the request scope');
});

test('signing a prepared document stamps only that workspace\'s layout', async () => {
  const a = await tenant('pdf-scope-a@example.com');
  const b = await tenant('pdf-scope-b@example.com');
  const jobA = await field.createJobTx(a.scope, { customer_name: 'Lee Example', customer_email: 'lee@example.com', address: '12 Elm St' });
  const jobB = await field.createJobTx(b.scope, { customer_name: 'Ana Example', customer_email: 'ana@example.com', address: '9 Oak St' });
  const srcA = await upload(a, await samplePdf(1));
  const srcB = await upload(b, await samplePdf(1));
  const tA = await signer.saveSignTemplate(a.scope, { name: 'Auth A', document_id: srcA, fields: 'signature 1 72 120' });
  const tB = await signer.saveSignTemplate(b.scope, { name: 'Auth B', document_id: srcB, fields: 'signature 1 72 120' });
  const usedA = await signer.useOnJob(a.scope, { template_id: tA.id, job_id: jobA.id });
  const usedB = await signer.useOnJob(b.scope, { template_id: tB.id, job_id: jobB.id });
  const db = { get: async (sql, args) => (await q(sql, args))[0] || null };
  assert.equal(await signer.layoutOf(db, a.scope, usedB.document_id), null, 'another workspace layout is not returned');
  assert.equal(Number((await signer.layoutOf(db, a.scope, usedA.document_id)).document_id), Number(usedA.document_id));
  const req = await signing.requestSignature(a.scope, { document_id: usedA.document_id, signer_name: 'Lee Example' });
  const signed = await signing.signPublic(req.token, { agree: '1', typed_name: 'Lee Example', png: PNG_1PX });
  assert.ok(signed.signed_document_id);
  const [layoutA] = await q('SELECT * FROM field_pdf_sign_layouts WHERE document_id=?', [usedA.document_id]);
  const [layoutB] = await q('SELECT * FROM field_pdf_sign_layouts WHERE document_id=?', [usedB.document_id]);
  assert.equal(Number(layoutA.signed_document_id), Number(signed.signed_document_id));
  assert.equal(layoutB.signed_document_id, null, 'another workspace layout is untouched');
  const { readFileSync } = await import('node:fs');
  const stampSql = readFileSync(new URL('../src/field/pdf-signer.js', import.meta.url), 'utf8').match(/UPDATE field_pdf_sign_layouts SET signed_document_id=\? WHERE[^'`]*/)[0];
  const params = [signed.signed_document_id, usedB.document_id, a.scope.workspaceId, a.scope.projectId];
  const crossed = await q(stampSql, params.slice(0, (stampSql.match(/\?/g) || []).length));
  assert.equal(Number(crossed.affectedRows), 0);
  assert.equal((await q('SELECT signed_document_id FROM field_pdf_sign_layouts WHERE document_id=?', [usedB.document_id]))[0].signed_document_id, null);
});

test('an owner-only PDF is not a template source for a non-owner role; the owner can', async () => {
  const a = await tenant('pdf-own@example.com');
  const src = await upload(a, await samplePdf(1), 'Private.pdf');
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [src]);
  const member = { ...a.scope, role: 'member' };
  await rejects(signer.saveSignTemplate(member, { name: 'Leak', document_id: src, fields: 'signature 1 1 1' }), 404);
  const t = await signer.saveSignTemplate(a.scope, { name: 'Private', document_id: src, fields: 'signature 1 1 1' });
  assert.ok(t.id);
});

test('fail open: a layout whose file cannot be stamped never blocks the customer signature', async () => {
  const a = await tenant('pdf-open@example.com');
  const bad = (await docs.uploadDocument(a.scope, { file: { upload: true, filename: 'broken.txt', mimetype: 'text/plain', buffer: Buffer.from('not a pdf') } })).ids[0];
  await q('INSERT INTO field_pdf_sign_layouts (document_id, workspace_id, project_id, template_id, fields) VALUES (?,?,?,?,?)', [bad, a.workspaceId, a.projectId, 1, JSON.stringify([{ type: 'signature', page: 1, x: 10, y: 10, w: 100, h: 30 }])]);
  const req = await signing.requestSignature(a.scope, { document_id: bad, signer_name: 'Lee Example' });
  const signed = await signing.signPublic(req.token, { agree: '1', typed_name: 'Lee Example', png: PNG_1PX });
  assert.ok(signed.signature_id, 'the signature was saved');
  assert.equal(signed.signed_document_id, null);
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM field_document_sign_requests WHERE status='signed'"))[0].n), 1);
});

test('a refused IDAT decode leaves the signature request pending and writes no signature', async (t) => {
  const owner = await tenant('pdf-limit@example.com');
  const pdf = await samplePdf(1);
  const doc = await upload(owner, pdf);
  const request = await signing.requestSignature(owner.scope, { document_id: doc, signer_name: 'Lee Example' });
  // Exercise the real decoder's output-limit error with the normal one-pixel fixture.
  const inflate = zlib.inflateSync;
  t.mock.method(zlib, 'inflateSync', (input, options) => {
    assert.equal(options.maxOutputLength, 5);
    return inflate(input, { ...options, maxOutputLength: 1 });
  });
  await rejects(signing.signPublic(request.token, { agree: '1', typed_name: 'Lee Example', png: PNG_1PX }), 413);
  assert.equal((await signing.findRequest(request.token)).request.state, 'pending');
  const rows = await q('SELECT id FROM field_signatures WHERE workspace_id=? AND project_id=?', [owner.workspaceId, owner.projectId]);
  assert.equal(rows.length, 0);
  const png = Buffer.from(PNG_1PX.split(',')[1], 'base64');
  await rejects(signer.stampSigned(pdf, [], { png, typedName: 'Lee Example' }), 413);
});
