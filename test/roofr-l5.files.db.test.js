// test/roofr-l5.files.db.test.js - Roofr L5 files finish through the store, the routes and the proposal builder.
// RX-w2-37 upload status, RX-w2-44 expiring download link, RX-w3-27 PDF section anywhere, RX-w2-46 files reused in proposals.
// Synthetic data only. Storage goes to a throwaway FILE_STORAGE_DIR.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-files-l5-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const documents = await import('../src/field/documents.js');
const proposals = await import('../src/field/proposals.js');
const { PDFDocument, PDFName } = await import('@cantoo/pdf-lib');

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

test('RX-w2-37 a PDF is processing until its check runs, then ready with its page count; a damaged PDF fails with the reason and stays downloadable; other files are ready at once', async () => {
  const a = await tenant('l5-status@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Status Job', address: '1 Test Ln' });
  const good = (await upload(a.scope, job.id, 'plan.pdf', await pdfOf(3), 'application/pdf')).ids[0];
  const broken = (await upload(a.scope, job.id, 'broken.pdf', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('this is not a real pdf body at all')]), 'application/pdf')).ids[0];
  const note = (await upload(a.scope, job.id, 'notes.txt', Buffer.from('plain text'), 'text/plain')).ids[0];
  const row = id => one('SELECT status, status_error, page_count FROM field_documents WHERE id=?', [id]);
  assert.equal((await row(good)).status, 'processing'); assert.equal((await row(broken)).status, 'processing'); assert.equal((await row(note)).status, 'ready');
  const live = await documents.listDocuments(a.scope, { job_id: job.id });
  assert.equal(live.find(d => d.id === good).status_view, 'processing');
  assert.equal(live.find(d => d.id === note).status_view, 'ready');
  assert.deepEqual(await documents.processDocument(good, a.workspaceId, a.projectId), { ready: true, pages: 3 });
  assert.deepEqual(await documents.processDocument(broken, a.workspaceId, a.projectId), { failed: 'unreadable' });
  assert.deepEqual(await documents.processDocument(good, a.workspaceId, a.projectId), { skipped: 'already ready' }, 'a repeat run changes nothing');
  assert.deepEqual([(await row(good)).status, Number((await row(good)).page_count)], ['ready', 3]);
  const bad = await row(broken);
  assert.equal(bad.status, 'failed'); assert.match(bad.status_error, /damaged or password-protected/);
  const after = await documents.listDocuments(a.scope, { job_id: job.id });
  assert.match(after.find(d => d.id === broken).status_note, /can still be downloaded/);
  assert.equal((await a.b.get(`/field/documents/${broken}/download`)).statusCode, 200, 'a failed check never blocks the download');
  const page = await a.b.get(`/field/documents?project=${a.projectId}`);
  assert.match(page.body, /needs attention/); assert.doesNotMatch(page.body, /field-doc-status\.js/, 'nothing is processing: no poll script');
});

test('RX-w2-37 the status poll answers for this workspace and project only, keeps owner-only files from members, and needs a session', async () => {
  const a = await tenant('l5-poll-a@example.com'); const b = await tenant('l5-poll-b@example.com');
  const mine = (await upload(a.scope, null, 'mine.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  const theirs = (await upload(b.scope, null, 'theirs.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  const r = await a.b.get(`/field/documents/status?project=${a.projectId}&ids=${mine},${theirs}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json().items.map(i => [i.id, i.status]), [[mine, 'processing']], 'the other workspace file id is not even named');
  assert.match(r.headers['cache-control'], /no-store/);
  await documents.processDocument(mine, a.workspaceId, a.projectId);
  assert.deepEqual((await a.b.get(`/field/documents/status?project=${a.projectId}&ids=${mine}`)).json().items.map(i => [i.id, i.status, i.pages]), [[mine, 'ready', 1]]);
  assert.equal((await a.b.get(`/field/documents/status?project=${b.projectId}&ids=${mine}`)).statusCode, 404, 'another workspace project is not found');
  const anon = await createBrowser(app).get(`/field/documents/status?project=${a.projectId}&ids=${mine}`);
  assert.notEqual(anon.statusCode, 200);
  assert.deepEqual(await documents.documentStatuses({ ...a.scope, role: 'member' }, String(mine)), [{ id: mine, status: 'ready', note: '', pages: 1 }]);
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [mine]);
  assert.deepEqual(await documents.documentStatuses({ ...a.scope, role: 'member' }, String(mine)), [], 'an owner-only file is hidden from a member');
  assert.equal((await documents.documentStatuses(a.scope, String(mine))).length, 1, 'the owner still sees it');
});

test('RX-w2-44 an expiring link opens one file without a session: attachment, 10 minutes, tampered / expired / other-workspace / archived / moved all give the same 404 as a missing file', async () => {
  const dl = await import('../src/field/document-link.js');
  const a = await tenant('l5-link-a@example.com'); const b = await tenant('l5-link-b@example.com');
  const job = await a.must('board', { action: 'create', customer_name: 'Link Job', address: '2 Test Ln' });
  const bytes = await pdfOf(2);
  const mine = (await upload(a.scope, job.id, 'Estimate & <A> final.pdf', bytes, 'application/pdf')).ids[0];
  const projectLevel = (await upload(a.scope, null, 'brochure.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  const theirs = (await upload(b.scope, null, 'theirs.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  const anon = createBrowser(app);
  const mint = async (who, id, project) => who.b.get(`/field/documents/${id}/link?project=${project}&format=json`);

  const made = await mint(a, mine, a.projectId);
  assert.equal(made.statusCode, 200, made.body);
  const body = made.json();
  assert.match(body.path, /^\/dl\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/); assert.equal(body.expires_in_seconds, 600);
  assert.ok(Date.parse(body.expires_at) - Date.now() <= 600000 && Date.parse(body.expires_at) - Date.now() > 590000);
  assert.match(made.headers['cache-control'], /no-store/);
  const page = await a.b.get(`/field/documents/${mine}/link?project=${a.projectId}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /\/dl\//); assert.match(page.body, /Estimate &amp; &lt;A&gt; final\.pdf/, 'the file name is escaped'); assert.doesNotMatch(page.body, /Estimate & <A>/);

  // No session cookie: the link alone opens the file, as an attachment.
  const got = await anon.get(body.path);
  assert.equal(got.statusCode, 200, got.body);
  assert.equal(got.headers['content-type'], 'application/pdf'); assert.match(got.headers['content-disposition'], /^attachment; filename="/);
  assert.equal(got.headers['x-content-type-options'], 'nosniff'); assert.match(got.headers['cache-control'], /no-store/);
  assert.equal(Buffer.compare(got.rawPayload, bytes), 0);
  assert.notEqual((await anon.get(`/field/documents/${mine}/download`)).statusCode, 200, 'the plain download still needs a session');
  assert.equal((await a.b.get(`/field/documents/${mine}/download`)).statusCode, 200, 'the signed-in download is unchanged');

  // Every failure is the same 404 body a missing file gives.
  const missing = await anon.get('/dl/' + 'A'.repeat(40) + '.' + 'B'.repeat(43));
  assert.equal(missing.statusCode, 404);
  const expired = dl.mintDownloadToken({ workspaceId: a.workspaceId, projectId: a.projectId, jobId: job.id, documentId: mine }, Date.now() - 11 * 60000);
  const tampered = body.path.slice(0, -2) + (body.path.endsWith('AA') ? 'BB' : 'AA');
  const otherWs = dl.mintDownloadToken({ workspaceId: b.workspaceId, projectId: b.projectId, jobId: job.id, documentId: mine }); // B's own signature, A's file id
  const otherProject = dl.mintDownloadToken({ workspaceId: a.workspaceId, projectId: a.projectId + 999, jobId: job.id, documentId: mine });
  const wrongJob = dl.mintDownloadToken({ workspaceId: a.workspaceId, projectId: a.projectId, jobId: null, documentId: mine });
  const noSuchId = dl.mintDownloadToken({ workspaceId: a.workspaceId, projectId: a.projectId, jobId: null, documentId: 987654 });
  for (const [what, p] of [['expired', expired.path], ['tampered', tampered], ['a signature minted for another workspace', otherWs.path], ['another project', otherProject.path], ['a job that does not match', wrongJob.path], ['a file id that does not exist', noSuchId.path]]) {
    const r = await anon.get(p);
    assert.equal(r.statusCode, 404, what); assert.equal(r.body, missing.body, `${what}: same body as a missing file`);
  }
  assert.equal((await anon.get(body.path)).statusCode, 200, 'the good link is still good after the refusals');

  // Staff side: another workspace's file id, a wrong project, a bad id, an archived file.
  assert.equal((await mint(a, theirs, a.projectId)).statusCode, 404, 'B file id asked by A');
  assert.equal((await mint(b, mine, b.projectId)).statusCode, 404, 'A file id asked by B');
  assert.equal((await mint(a, mine, b.projectId)).statusCode, 404, 'right file, a project that is not this workspace\'s: no link');
  assert.equal((await mint(a, 'abc', a.projectId)).statusCode, 404);
  assert.equal((await a.b.get(`/field/documents/${mine}/link`)).statusCode, 404, 'the project is required');
  assert.notEqual((await anon.get(`/field/documents/${mine}/link?project=${a.projectId}&format=json`)).statusCode, 200, 'a link cannot be made without a session');
  assert.equal((await mint(a, projectLevel, a.projectId)).statusCode, 200, 'a project-level file gets a link too');
  await documents.archiveDocument(a.scope, { document_id: mine });
  assert.equal((await mint(a, mine, a.projectId)).statusCode, 404, 'an archived file has no link');
  const afterArchive = await anon.get(body.path);
  assert.equal(afterArchive.statusCode, 404); assert.equal(afterArchive.body, missing.body, 'a link made before the file was archived stops working');
  assert.match((await a.b.get(`/field/documents?project=${a.projectId}`)).body, /\/field\/documents\/\d+\/link\?project=/, 'the list offers the link');
});

test('RX-w2-44 owner-only files: a member cannot make a link, the owner can, and the public route never needs the role', async () => {
  const a = await tenant('l5-link-own@example.com');
  const secret = (await upload(a.scope, null, 'owner-only.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  await q("UPDATE field_documents SET access='owner' WHERE id=?", [secret]);
  assert.equal((await a.b.get(`/field/documents/${secret}/link?project=${a.projectId}&format=json`)).statusCode, 200, 'the owner may');
  const member = await createWorkspaceMember(a);
  const r = await member.get(`/field/documents/${secret}/link?project=${a.projectId}&format=json`);
  assert.ok([403, 404].includes(r.statusCode), `a member is refused: ${r.statusCode}`);
});
async function createWorkspaceMember(t) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [t.workspaceId, `crew-${t.workspaceId}@example.com`, 'x', 'Crew Member', 'member']);
  return createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` });
}

// ---------- RX-w3-27: PDF section anywhere ----------
const sized = async (count, size) => { const d = await PDFDocument.create(); for (let i = 0; i < count; i++) d.addPage([size, size]); return Buffer.from(await d.save()); };
const bigPdf = async (mb) => { const d = await PDFDocument.create(); d.addPage([200, 200]); d.context.register(d.context.stream(new Uint8Array(mb * 1048576))); return Buffer.from(await d.save({ useObjectStreams: false })); };
const storedPdf = rel => fs.readFileSync(path.join(process.env.FILE_STORAGE_DIR, rel));
const sizesOf = async bytes => (await PDFDocument.load(bytes)).getPages().map(p => Math.round(p.getWidth()));
const attach = (scope, id, filename, buffer) => proposals.addAttachment(scope, { id, attachment: { buffer, filename } });
const draftOf = (a, f) => proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });

test('RX-w3-27 attaching a PDF makes its section; the proposal PDF puts the file where the section was moved; remove is refused on a PDF section', async () => {
  const a = await tenant('l5-section@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await draftOf(a, f);
  const attA = await attach(a.scope, made.id, 'Spec A.pdf', await sized(2, 200));
  const attB = await attach(a.scope, made.id, 'Spec B.pdf', await sized(1, 300));
  let p = await proposals.readProposal(a.scope, made.id);
  assert.deepEqual(p.sections.filter(s => s.type === 'pdf').map(s => [s.id, s.name, s.attachment_id, s.visible]), [[`pdf${attA.id}`, 'Spec A', attA.id, true], [`pdf${attB.id}`, 'Spec B', attB.id, true]]);
  assert.equal(p.sections.at(-1).type, 'pdf', 'new files start at the end of the list');
  assert.deepEqual(p.sections.filter(s => s.type !== 'pdf').map(s => s.type), ['cover', 'intro', 'estimate', 'photos', 'report', 'terms', 'warranty'], 'the other sections are as they were');

  // The builder layout action: a PDF section cannot be removed or added by hand.
  const layout = async (extra) => { const r = await a.act('proposal', { action: 'save-layout', id: made.id, revision: p.revision, ...extra }); if (r.statusCode === 200) p = await proposals.readProposal(a.scope, made.id); return r; };
  let r = await layout({ op: 'remove', section_id: `pdf${attA.id}` });
  assert.equal(r.statusCode, 400); assert.match(r.json().error, /Remove the file under PDF attachments/);
  r = await layout({ op: 'add', type: 'pdf' });
  assert.equal(r.statusCode, 400);
  // Move B straight below the Estimate (five steps up from the end of the list).
  for (let i = 0; i < 5; i++) { r = await layout({ op: 'up', section_id: `pdf${attB.id}` }); assert.equal(r.statusCode, 200, r.body); }
  assert.deepEqual(p.sections.map(s => s.type).slice(0, 5), ['cover', 'intro', 'estimate', 'pdf', 'photos']);

  const plain = await draftOf(a, f);
  const plainSent = await proposals.sendProposal(a.scope, { id: plain.id, revision: 1 });
  const plainPages = (await sizesOf(storedPdf(plainSent.pdf_path))).length;
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const sizes = await sizesOf(storedPdf(sent.pdf_path));
  assert.equal(sizes.length, plainPages + 3);
  const at300 = sizes.indexOf(300);
  assert.ok(at300 >= 2 && at300 < sizes.length - 2, `B sits inside the proposal pages, after the estimate (page ${at300 + 1} of ${sizes.length})`);
  assert.deepEqual(sizes.slice(-2), [200, 200], 'A is still last');
  assert.ok(sizes.slice(0, at300).every(w => w !== 200 && w !== 300), 'only proposal pages before B');
});

test('RX-w3-27 existing proposals render as before: a file with no section is appended last; a hidden section leaves its file out of the PDF, the page list and the customer download', async () => {
  const a = await tenant('l5-legacy@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await draftOf(a, f);
  await attach(a.scope, made.id, 'Spec A.pdf', await sized(2, 200));
  await attach(a.scope, made.id, 'Spec B.pdf', await sized(1, 300));
  await q('UPDATE field_proposals SET sections=NULL WHERE id=?', [made.id]); // the shape of a proposal made before sections held files
  const p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.sections.some(s => s.type === 'pdf'), false);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const sizes = await sizesOf(storedPdf(sent.pdf_path));
  assert.deepEqual(sizes.slice(-3), [200, 200, 300], 'attachments last, in the order they were attached');

  const second = await draftOf(a, f);
  const x = await attach(a.scope, second.id, 'Hidden one.pdf', await sized(2, 200));
  await attach(a.scope, second.id, 'Shown one.pdf', await sized(1, 300));
  let q2 = await proposals.readProposal(a.scope, second.id);
  const hide = await a.act('proposal', { action: 'save-layout', id: second.id, revision: q2.revision, op: 'hide', section_id: `pdf${x.id}` });
  assert.equal(hide.statusCode, 200, hide.body);
  q2 = await proposals.readProposal(a.scope, second.id);
  const sent2 = await proposals.sendProposal(a.scope, { id: second.id, revision: q2.revision });
  const sizes2 = await sizesOf(storedPdf(sent2.pdf_path));
  assert.equal(sizes2.at(-1), 300); assert.equal(sizes2.filter(w => w === 200).length, 0, 'the hidden file is not in the PDF');
  const anon = createBrowser(app);
  assert.equal((await anon.get(`${sent2.public_path}/attachments/1.pdf`)).statusCode, 404, 'the hidden file is not offered to the customer');
  assert.equal((await anon.get(`${sent2.public_path}/attachments/2.pdf`)).statusCode, 200);
  const page = (await anon.get(sent2.public_path)).body;
  assert.match(page, /Shown one\.pdf/); assert.doesNotMatch(page, /Hidden one\.pdf/);
});

test('RX-w3-27 removing a file takes its section with it', async () => {
  const a = await tenant('l5-remove@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await draftOf(a, f);
  const x = await attach(a.scope, made.id, 'Spec.pdf', await sized(1, 200));
  assert.equal((await proposals.readProposal(a.scope, made.id)).sections.some(s => s.type === 'pdf'), true);
  await proposals.removeAttachment(a.scope, { id: made.id, attachment_id: x.id });
  assert.deepEqual((await proposals.readProposal(a.scope, made.id)).sections.map(s => s.type), ['cover', 'intro', 'estimate', 'photos', 'report', 'terms', 'warranty']);
});

test('RX-w3-27 the limit is 20 MB a file, 300 pages and 50 MB a proposal; a 12 MB file (over the old 10 MB limit) works', async () => {
  const a = await tenant('l5-limit@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await draftOf(a, f);
  assert.equal(proposals.MAX_ATTACHMENT_BYTES, 20 * 1048576);
  const twelve = await bigPdf(12);
  assert.ok(twelve.length > 10 * 1048576 && twelve.length < proposals.MAX_ATTACHMENT_BYTES);
  assert.equal((await attach(a.scope, made.id, 'Twelve.pdf', twelve)).pages, 1, '12 MB is accepted now');
  await assert.rejects(attach(a.scope, made.id, 'Huge.pdf', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(proposals.MAX_ATTACHMENT_BYTES)])), { statusCode: 413, message: /20 MB or less/ });
  await assert.rejects(attach(a.scope, made.id, 'Many pages.pdf', await sized(proposals.MAX_ATTACHMENT_PAGES + 1, 100)), { statusCode: 400, message: /300 pages at most/ });
  await attach(a.scope, made.id, 'Second.pdf', await bigPdf(19));
  await attach(a.scope, made.id, 'Third.pdf', await bigPdf(18)); // 12 + 19 + 18 = 49 MB
  await assert.rejects(attach(a.scope, made.id, 'Fourth.pdf', await bigPdf(3)), { statusCode: 413, message: /total 50 MB at most/ });
  assert.equal((await proposals.listAttachments(a.scope, made.id)).length, 3, 'the refusals stored nothing');
});

// ---------- RX-w2-46: files reused in proposals ----------
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxD/2Q==', 'base64');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const GPS = 'SECRETGPSMARKER';
const jsonOf = v => (typeof v === 'string' ? JSON.parse(v) : v);
const jpegWithGps = () => { const payload = Buffer.from(`Exif\0\0${GPS}`); const len = Buffer.alloc(2); len.writeUInt16BE(payload.length + 2); return Buffer.concat([JPEG.subarray(0, 2), Buffer.from([0xff, 0xe1]), len, payload, JPEG.subarray(2)]); };
const imageCount = async bytes => { const d = await PDFDocument.load(bytes); let n = 0; for (const [, obj] of d.context.enumerateIndirectObjects()) { const sub = obj.dict && obj.dict.get(PDFName.of('Subtype')); if (sub && String(sub) === '/Image') n += 1; } return n; };

test('RX-w2-46 the picker offers this job and project PDFs and JPEG/PNG images; an image becomes a photo of the proposal (document id kept, EXIF stripped in the PDF), PDFs still attach', async () => {
  const a = await tenant('l5-pick@example.com'); const b = await tenant('l5-pick-b@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await draftOf(a, f);
  const jpg = (await upload(a.scope, f.job.id, 'Front & <side>.jpg', jpegWithGps(), 'image/jpeg')).ids[0];
  const png = (await upload(a.scope, null, 'Sketch.png', PNG, 'image/png')).ids[0];
  const pdf = (await upload(a.scope, f.job.id, 'Brochure.pdf', await sized(1, 200), 'application/pdf')).ids[0];
  const gif = (await upload(a.scope, f.job.id, 'anim.gif', Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'), 'image/gif')).ids[0];
  const theirs = (await upload(b.scope, null, 'Theirs.jpg', JPEG, 'image/jpeg')).ids[0];
  const other = await a.must('board', { action: 'create', customer_name: 'Other Job', address: '1 Elsewhere' });
  const elsewhere = (await upload(a.scope, other.id, 'Other job.jpg', JPEG, 'image/jpeg')).ids[0];

  let p = await proposals.readProposal(a.scope, made.id);
  const list = await proposals.attachableDocuments(a.scope, p);
  assert.deepEqual(list.map(d => [d.name, d.kind]).sort(), [['Brochure.pdf', 'pdf'], ['Front & <side>.jpg', 'image'], ['Sketch.png', 'image']], 'this job and the project level; not a GIF, not another job, not another workspace');
  const page = await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Image: added as a photo/); assert.match(page.body, /Front &amp; &lt;side&gt;\.jpg/); assert.doesNotMatch(page.body, /Front & <side>/);

  // An image is a photo; a PDF is an attachment; the rest are refused with the reason.
  const must = (id) => a.must('proposal', { action: 'attach-document', id: made.id, document_id: id });
  const asPhoto = await must(jpg);
  assert.deepEqual([asPhoto.photo, asPhoto.document_id], [true, jpg]);
  assert.deepEqual((await proposals.readProposal(a.scope, made.id)).document_photos, [jpg]);
  assert.equal((await must(png)).photo, true);
  const asPdf = await must(pdf); assert.equal(asPdf.pages, 1);
  assert.equal((await proposals.listAttachments(a.scope, made.id)).length, 1, 'only the PDF is an attachment');
  for (const [id, code, re] of [[jpg, 409, /already a photo/], [gif, 400, /does not start with %PDF-/], [theirs, 404, /Document not found/], [elsewhere, 400, /another job/], [999999, 404, /Document not found/]]) {
    const r = await a.act('proposal', { action: 'attach-document', id: made.id, document_id: id });
    assert.equal(r.statusCode, code, `${id}: ${r.body}`); assert.match(r.json().error, re);
  }
  const bad = (await upload(a.scope, f.job.id, 'Not an image.jpg', Buffer.from('this is plain text, not an image at all'), 'image/jpeg')).ids[0];
  const rb = await a.act('proposal', { action: 'attach-document', id: made.id, document_id: bad });
  assert.equal(rb.statusCode, 400); assert.match(rb.json().error, /not a readable JPEG, PNG, or HEIC/);
  await q('UPDATE field_documents SET size_bytes=? WHERE id=?', [11 * 1048576, elsewhere]);
  await q('UPDATE field_documents SET job_id=? WHERE id=?', [f.job.id, elsewhere]);
  const big = await a.act('proposal', { action: 'attach-document', id: made.id, document_id: elsewhere });
  assert.equal(big.statusCode, 413); assert.match(big.json().error, /10 MB or less/);

  // The other workspace can neither add this workspace's image to its own proposal nor add anything to this proposal.
  const fb = await seedRoofr(b);
  const theirProposal = await draftOf(b, fb);
  await assert.rejects(proposals.attachDocument(b.scope, { id: theirProposal.id, document_id: jpg }), { statusCode: 404 });
  await assert.rejects(proposals.attachDocument(b.scope, { id: made.id, document_id: theirs }), { statusCode: 404 });
  await assert.rejects(proposals.removeDocumentPhoto(b.scope, { id: made.id, document_id: jpg }), { statusCode: 404 });

  // Other edits survive the add and the remove; the removal leaves the PDF attachment alone.
  await q('UPDATE field_proposals SET option_edits=? WHERE id=?', [JSON.stringify({ options: {}, settings: { show_line_subtotals: false, document_photos: [jpg, png] } }), made.id]);
  await proposals.removeDocumentPhoto(a.scope, { id: made.id, document_id: png });
  const kept = jsonOf((await one('SELECT option_edits FROM field_proposals WHERE id=?', [made.id])).option_edits);
  assert.deepEqual([kept.settings.show_line_subtotals, kept.settings.document_photos], [false, [jpg]]);
  await assert.rejects(proposals.removeDocumentPhoto(a.scope, { id: made.id, document_id: png }), { statusCode: 404 });
  await proposals.removeDocumentPhoto(a.scope, { id: made.id, document_id: jpg });
  assert.equal(jsonOf((await one('SELECT option_edits FROM field_proposals WHERE id=?', [made.id])).option_edits).settings.document_photos, undefined);
  assert.equal((await proposals.listAttachments(a.scope, made.id)).length, 1);

  // The photo is inside the PDF the customer signs, without the phone's EXIF.
  await proposals.addDocumentPhoto(a.scope, { id: made.id, document_id: jpg });
  const plain = await draftOf(a, f);
  const plainSent = await proposals.sendProposal(a.scope, { id: plain.id, revision: 1 });
  const cur = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: cur.revision });
  const withPhoto = storedPdf(sent.pdf_path);
  assert.equal(await imageCount(withPhoto), (await imageCount(storedPdf(plainSent.pdf_path))) + 1, 'one more image in the PDF');
  assert.ok(!withPhoto.includes(Buffer.from(GPS)), 'the EXIF block of the original is not in the PDF');
  assert.ok((await documents.documentBytes((await one('SELECT * FROM field_documents WHERE id=?', [jpg])))).includes(Buffer.from(GPS)), 'the original file in the File Manager is untouched');
  const late = await a.act('proposal', { action: 'attach-document', id: made.id, document_id: png });
  assert.equal(late.statusCode, 409, 'a sent proposal is frozen');
});

test('RX-w2-46 six File Manager photos at most; an owner-only image is not offered to a member and a member cannot add it; an archived image drops out of the PDF', async () => {
  const a = await tenant('l5-photos6@example.com');
  const f = await seedRoofr(a);
  const made = await draftOf(a, f);
  const ids = [];
  for (let i = 0; i < 7; i++) ids.push((await upload(a.scope, f.job.id, `Photo ${i}.jpg`, Buffer.concat([JPEG, Buffer.from(`\n${i}`)]), 'image/jpeg')).ids[0]);
  for (let i = 0; i < 6; i++) await proposals.addDocumentPhoto(a.scope, { id: made.id, document_id: ids[i] });
  await assert.rejects(proposals.addDocumentPhoto(a.scope, { id: made.id, document_id: ids[6] }), { statusCode: 400, message: /at most 6 photos/ });
  assert.equal((await proposals.readProposal(a.scope, made.id)).document_photos.length, 6);

  await q("UPDATE field_documents SET access='owner' WHERE id=?", [ids[0]]);
  const member = { ...a.scope, role: 'member' };
  const p = await proposals.readProposal(a.scope, made.id);
  assert.ok(!(await proposals.attachableDocuments(member, p)).some(d => d.id === ids[0]), 'owner-only: not offered to a member');
  assert.ok((await proposals.attachableDocuments(a.scope, p)).some(d => d.id === ids[0]), 'the owner still sees it');
  assert.ok(!(await proposals.documentPhotoList(member, p)).some(d => d.id === ids[0]));
  const fresh = await draftOf(a, f);
  await assert.rejects(proposals.addDocumentPhoto(member, { id: fresh.id, document_id: ids[0] }), { statusCode: 404 });
  const view = await proposals.readProposal(a.scope, made.id);
  assert.equal((await proposals.photosFor(member, view)).length, 5, 'the PDF built by a member leaves the owner-only image out');
  assert.equal((await proposals.photosFor(a.scope, view)).length, 6);
  await documents.archiveDocument(a.scope, { document_id: ids[1] });
  assert.equal((await proposals.photosFor(a.scope, view)).length, 5, 'an archived image drops out');
});

test('RX-w2-46 template editor (minimal): the cover photo box offers this project photos by name, and only this project', async () => {
  const a = await tenant('l5-tpl@example.com'); const b = await tenant('l5-tpl-b@example.com');
  const f = await seedRoofr(a);
  const photos = await import('../src/field/photos.js');
  const { randomUUID } = await import('node:crypto');
  const jb = await a.must('board', { action: 'create', customer_name: 'Photo Job', address: '3 Test Ln' });
  const mine = await photos.insertPhoto(a.scope, { client_uuid: randomUUID(), job_id: jb.id, caption: 'Front elevation', mime: 'image/jpeg' });
  await photos.insertPhoto(b.scope, { client_uuid: randomUUID(), caption: 'Another company roof', mime: 'image/jpeg' });
  const page = await a.b.get(`/field/templates?project=${a.projectId}&template=${f.template_id}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 300));
  assert.match(page.body, /<datalist id="tpl-cover-photos">/); assert.match(page.body, new RegExp(`<option value="${mine.id}">Front elevation</option>`));
  assert.doesNotMatch(page.body, /Another company roof/);
  assert.match(page.body, /name="cover_photo_id"[^>]*list="tpl-cover-photos"/);
});

test('File Manager returns a private first-page JPEG for a PDF, including a pre-existing file', async () => {
  const a = await tenant('thumb@example.test');
  const b = await tenant('other-thumb@example.test');
  const file = (await upload(a.scope, null, 'roof-plan.pdf', await pdfOf(2), 'application/pdf')).documents[0];
  const url = '/field/documents/' + file.id + '/download?thumb=1&project=' + a.projectId;
  const image = await a.b.get(url);
  assert.equal(image.statusCode, 200);
  assert.match(image.headers['content-type'], /image\/jpeg/);
  assert.equal(image.rawPayload.subarray(0,2).toString('hex'), 'ffd8');
  assert.match(image.headers['cache-control'], /private/);
  assert.equal((await b.b.get(url)).statusCode, 404);
  assert.deepEqual((await a.b.get(url)).rawPayload, image.rawPayload);
  const original = await a.b.get('/field/documents/' + file.id + '/download');
  assert.equal(original.rawPayload.subarray(0,4).toString(), '%PDF');
});

test('a proposal template reuses selected project PDFs and photos and rejects private, job and foreign files', async () => {
  const a = await tenant('template-files@example.com'), other = await tenant('other-files@example.com');
  const f = await seedRoofr(a), id = f.template_id;
  const pdf = (await upload(a.scope, null, 'Product sheet.pdf', await pdfOf(2), 'application/pdf')).ids[0];
  const photo = (await upload(a.scope, null, 'Sample.png', PNG, 'image/png')).ids[0];
  const job = (await upload(a.scope, f.job.id, 'Job only.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  const privateId = (await documents.uploadDocument(a.scope, {access:'owner', file:{upload:true,filename:'Private.pdf',mimetype:'application/pdf',buffer:await pdfOf(1)}})).ids[0];
  const foreign = (await upload(other.scope, null, 'Other.pdf', await pdfOf(1), 'application/pdf')).ids[0];
  async function pick(file, action = 'template-file-add') {
    const { revision } = await one('SELECT revision FROM field_templates WHERE id=?', [id]);
    return a.act('templates', {action, template_id:id, document_id:file, revision});
  }
  for (const file of [privateId, job, foreign]) assert.equal((await pick(file)).statusCode, 404);
  for (const file of [pdf, photo]) assert.equal((await pick(file)).statusCode, 200);
  const page = await a.b.get('/field/templates?project=' + a.projectId + '&template=' + id);
  assert.match(page.body, /Included project files/); assert.match(page.body, /Product sheet\.pdf/);
  const draft = await draftOf(a, f), view = await proposals.readProposal(a.scope, draft.id);
  assert.deepEqual(view.document_photos, [photo]); assert.equal(view.revision, 1);
  assert.deepEqual((await proposals.listAttachments(a.scope, draft.id)).map(x=>[x.filename,x.pages]), [['Product sheet.pdf',2]]);
  const copy = await a.must('templates', { action:'duplicate', template_id:id, name:'Copied files' });
  const copied = await proposals.createProposal(a.scope, {template_id:copy.id,job_id:f.job.id});
  assert.equal((await proposals.listAttachments(a.scope, copied.id)).length,1);
  assert.equal((await pick(pdf, 'template-file-remove')).statusCode, 200);
  const later = await draftOf(a, f);
  assert.equal((await proposals.listAttachments(a.scope, later.id)).length, 0);
  assert.equal((await proposals.listAttachments(a.scope, draft.id)).length, 1);
  await q('UPDATE field_documents SET archived_at=NOW() WHERE id=?', [photo]);
  const before = await one('SELECT COUNT(*) n FROM field_proposals WHERE project_id=?',[a.projectId]);
  await assert.rejects(draftOf(a, f), /unavailable|no longer/i);
  assert.equal((await one('SELECT COUNT(*) n FROM field_proposals WHERE project_id=?',[a.projectId])).n,before.n);
});

test('a HEIC project file makes it through the builder and into the customer PDF as a JPEG', async () => {
  const a = await tenant('roof-heic@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const original = fs.readFileSync(new URL('./fixtures/roofr/gradient.heic', import.meta.url));
  const file = (await upload(a.scope, null, 'Roof inspection.heic', original, 'image/heic')).ids[0];
  const draft = await draftOf(a, f);
  await a.must('proposal', { action: 'attach-document', id: draft.id, document_id: file });
  const view = await proposals.readProposal(a.scope, draft.id);
  const [photo] = await proposals.photosFor(a.scope, view);
  assert.equal(photo.mime, 'image/jpeg');
  const control = await draftOf(a, f);
  const plain = await proposals.sendProposal(a.scope, {id:control.id, revision:1});
  const sent = await proposals.sendProposal(a.scope, {id:draft.id, revision:view.revision});
  assert.equal(await imageCount(storedPdf(sent.pdf_path)), 1 + await imageCount(storedPdf(plain.pdf_path)));
});

test('on a phone, a contractor can mark a job photo inside a draft and keep editing the same proposal', async t => {
  const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
  if (!fs.existsSync(DEFAULT_CHROME)) return t.skip('Chromium unavailable');
  const a = await tenant('roof-markup@example.com'), f = await seedRoofr(a);
  const { heicJpeg } = await import('../src/field/heic-photo.js');
  const thumb = await heicJpeg(fs.readFileSync(new URL('./fixtures/roofr/gradient.heic', import.meta.url)));
  const { insertPhoto } = await import('../src/field/photos.js');
  const shot = await insertPhoto(a.scope, {client_uuid:crypto.randomUUID(), job_id:f.job.id, thumb, caption:'Valley flashing'});
  const draft = await draftOf(a, f);
  if (!app.server.listening) await app.listen({port:0, host:'127.0.0.1'});
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const { config } = await import('../src/config.js');
  const phone = await launchPhone({width:390, height:844, mobile:true});
  const originalUrl = config.appUrl;
  config.appUrl = base;
  try {
    await phone.setCookies(base, {rh_session:session(a.userId, a.workspaceId)});
    await phone.open(base + '/field/proposal?project=' + a.projectId + '&id=' + draft.id);
    assert.equal(await phone.evaluate(`!!document.querySelector('[data-mark-photo="${shot.id}"]')`), true);
    await phone.evaluate(`document.querySelector('[data-mark-photo="${shot.id}"]').click()`);
    async function waitFor(expression) {
      for (let i=0; i<50; i++) {
        if (await phone.evaluate(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail('Timed out waiting for ' + expression + ': ' + await phone.evaluate('document.querySelector("[data-mark-dialog]")?.innerText'));
    }
    await waitFor('document.querySelector("dialog[open] #pe-canvas")?.width === 64');
    await phone.evaluate(`document.querySelector('[data-tool="stamp"]').click();
      document.querySelector('#pe-canvas').dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, clientX:100, clientY:100}));
      document.querySelector('#pe-save').click();`);
    await waitFor('!document.querySelector("dialog[open]")');
    assert.equal(await phone.evaluate('location.pathname'), '/field/proposal');
    const [marked] = await proposals.photosFor(a.scope, {job:f.job, photo_ids:[shot.id]});
    assert.equal(marked.marked_up, true);
    assert.notDeepEqual(marked.buffer, thumb);
  } finally { config.appUrl = originalUrl; await phone.close(); }
});
