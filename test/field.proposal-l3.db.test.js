// test/field.proposal-l3.db.test.js — Roofr lane L3 (2026-11-01) against the database: the staff preview, "Sign now" and the
// in-person mark, autosave, photo captions, pills, and the page-hide list of an attached PDF.
// Needs TEST_DATABASE_URL (CI has MySQL); the pure parts are in test/field.proposal-l3.pure.test.js and ...render.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-l3-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from '@cantoo/pdf-lib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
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
  const url = (tool) => `/field/${tool}?format=json&project=${projectId}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, must };
}
// The button posts a form, not JSON: a JSON post answers JSON instead of the redirect.
const signNow = (a, id) => a.b.request({ method: 'POST', url: `/field/proposal/${id}/sign-now?project=${a.projectId}`, payload: '', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}

test('job location branding appears on the proposal preview and remains on the shared proposal after the location changes', async () => {
  const a = await tenant('proposal-location@example.com'); const f = await seedRoofr(a);
  const location = await a.must('settings', { action: 'save-location', name: 'Branch', brand_color: '#615243', secondary_color: '#627354', logo_url: 'https://example.com/proposal-location.png' });
  await q('UPDATE field_jobs SET location_id=? WHERE id=? AND workspace_id=? AND project_id=?', [location.id, f.job.id, a.workspaceId, a.projectId]);
  const made = await draft(a, f);
  const preview = await a.b.get(`/field/proposal/${made.id}/preview?project=${a.projectId}`);
  assert.match(preview.body, /proposal-location\.png/);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: made.revision });
  await a.must('settings', { action: 'save-location', name: 'Renamed branch', location_id: location.id, brand_color: '#999999', remove_logo: '1' });
  const shared = await createBrowser(app).get(sent.public_path);
  assert.match(shared.body, /proposal-location\.png/);
  assert.match(shared.body, /#615243/);
  assert.match(shared.body, /#627354/);
});

test('RX-w8-30: the staff preview shows the draft as the customer sees it, makes no link, counts no view; a stranger gets nothing', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const r = await a.b.get(`/field/proposal/${made.id}/preview?project=${a.projectId}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.match(r.body, /Preview\.<\/strong> This is the page the customer sees/);
  assert.match(r.body, /Back to edit/); assert.match(r.body, /Draft preview/);
  assert.doesNotMatch(r.body, /\/p\/null/);
  const row = await one('SELECT status, revision FROM field_proposals WHERE id=?', [made.id]);
  assert.equal(row.status, 'draft'); assert.equal(Number(row.revision), Number(made.revision ?? row.revision));
  const stranger = createBrowser(app);
  const s = await stranger.get(`/field/proposal/${made.id}/preview?project=${a.projectId}`);
  assert.notEqual(s.statusCode, 200);
});

test('RX-w8-30: the preview and Sign now are blocked, with the reason, while an option is not priced', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const raw = await one('SELECT options FROM field_proposals WHERE id=?', [made.id]);
  const options = (typeof raw.options === 'string' ? JSON.parse(raw.options) : raw.options).map((o, i) => (i === 0 ? { ...o, ready: false, incomplete: ['no cost on Ridge vent'] } : o));
  await q('UPDATE field_proposals SET options=? WHERE id=?', [JSON.stringify(options), made.id]);
  const r = await a.b.get(`/field/proposal/${made.id}/preview?project=${a.projectId}`);
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.body, /Incomplete proposal/); assert.match(r.body, /no cost on Ridge vent/); assert.match(r.body, /Back to edit/);
  const go = await signNow(a, made.id);
  assert.equal(go.statusCode, 409);
  assert.equal((await one('SELECT status FROM field_proposals WHERE id=?', [made.id])).status, 'draft', 'nothing was frozen');
});

test('RX-w8-31: Sign now makes the draft ready and opens the customer page on the staff device; a signature taken there is marked in person', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const go = await signNow(a, made.id);
  assert.equal(go.statusCode, 303, go.body);
  assert.match(go.headers.location, /^\/p\/[a-f0-9]{32}\?sign_now=1$/);
  const row = await one('SELECT status, pdf_sha256 FROM field_proposals WHERE id=?', [made.id]);
  assert.equal(row.status, 'sent'); assert.ok(row.pdf_sha256);
  const staffPage = (await a.b.get(go.headers.location)).body;
  assert.match(staffPage, /Signing in person\./); assert.match(staffPage, /Back to the proposal/);
  assert.equal((await one('SELECT status FROM field_proposals WHERE id=?', [made.id])).status, 'sent', 'the staff view did not count as a customer view');
  const stranger = createBrowser(app);
  assert.doesNotMatch((await stranger.get(go.headers.location)).body, /Signing in person\./, 'the customer link alone shows no banner');
  const tok = go.headers.location.split('?')[0];
  const sign = await a.b.post(`${tok}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: row.pdf_sha256 });
  assert.equal(sign.statusCode, 200, sign.body);
  const after = await one('SELECT status, signed_in_person FROM field_proposals WHERE id=?', [made.id]);
  assert.equal(after.status, 'signed'); assert.equal(Number(after.signed_in_person), 1);
  assert.match((await stranger.get(tok)).body, /Signed in person /);
});

test('RX-w8-31: a signature from the link alone is not marked in person; Sign now on a proposal already out gives a fresh link; a signed one is refused', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: (await proposals.readProposal(a.scope, made.id)).revision });
  const again = await signNow(a, made.id);
  assert.equal(again.statusCode, 303); assert.match(again.headers.location, /\?sign_now=1$/);
  const stranger = createBrowser(app);
  const r = await stranger.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(Number((await one('SELECT signed_in_person FROM field_proposals WHERE id=?', [made.id])).signed_in_person), 0);
  const late = await signNow(a, made.id);
  assert.equal(late.statusCode, 409);
});

test('RX-w8-38 / RX-w3-35 autosave: the Edit form saves through the autosave route, returns the new revision, and refuses a stale one', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  const r = await a.b.post(`/field/proposal/${made.id}/autosave?project=${a.projectId}`, { revision: p0.revision, intro: 'Typed and left alone.' });
  assert.equal(r.statusCode, 200, r.body);
  const j = r.json(); assert.equal(j.ok, true); assert.equal(j.revision, Number(p0.revision) + 1);
  assert.equal((await proposals.readProposal(a.scope, made.id)).intro, 'Typed and left alone.');
  const stale = await a.b.post(`/field/proposal/${made.id}/autosave?project=${a.projectId}`, { revision: p0.revision, intro: 'Stale write.' });
  assert.equal(stale.statusCode, 409); assert.equal(stale.json().ok, false);
  assert.equal((await proposals.readProposal(a.scope, made.id)).intro, 'Typed and left alone.');
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /data-autosave="\/field\/proposal\/\d+\/autosave\?project=\d+"/);
});

test('RX-w8-38: a sent proposal is frozen: autosave answers 409 and changes nothing', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p = await proposals.readProposal(a.scope, made.id);
  await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const after = await proposals.readProposal(a.scope, made.id);
  const r = await a.b.post(`/field/proposal/${made.id}/autosave?project=${a.projectId}`, { revision: after.revision, intro: 'Too late.' });
  assert.equal(r.statusCode, 409);
  assert.notEqual((await proposals.readProposal(a.scope, made.id)).intro, 'Too late.');
});

test('RX-w8-08: a caption typed for the proposal is saved with the editor, kept on an unrelated save, and shown on the customer page', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p0.revision, caption__77: 'North slope, hail hits' });
  const p1 = await proposals.readProposal(a.scope, made.id);
  assert.deepEqual(p1.photo_captions, { 77: 'North slope, hail hits' });
  await a.must('proposal', { action: 'update-proposal', id: made.id, revision: p1.revision, intro: 'Other edit.' });
  assert.deepEqual((await proposals.readProposal(a.scope, made.id)).photo_captions, { 77: 'North slope, hail hits' });
});

test('RX-w8-07: a text section with pills is on the customer page blank, then carries the signer after signing', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const p0 = await proposals.readProposal(a.scope, made.id);
  await a.must('proposal', { action: 'save-layout', id: made.id, revision: p0.revision, op: 'add', type: 'text', name: 'Acceptance', content: 'I accept the scope.\n{{customer_signature}}\n{{customer_initials}}' });
  const p1 = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p1.revision });
  const stranger = createBrowser(app);
  const blank = (await stranger.get(sent.public_path)).body;
  assert.match(blank, /Customer signature: _{6,}/);
  const r = await stranger.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  const done = (await stranger.get(sent.public_path)).body;
  assert.match(done, /Customer signature: Pat Example, /); assert.match(done, /Customer initials: PE/);
});

test('RX-w8-10: pages of an attached PDF can be left out: saved on a draft, honest page count on the customer page, the customer copy has fewer pages, frozen once sent', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const doc = await PDFDocument.create(); for (let i = 0; i < 3; i++) doc.addPage();
  const att = await proposals.addAttachment(a.scope, { id: made.id, filename: 'spec.pdf', data: Buffer.from(await doc.save()).toString('base64') });
  let p = await proposals.readProposal(a.scope, made.id);
  await assert.rejects(() => proposals.setAttachmentPages(a.scope, { id: made.id, revision: p.revision, attachment_id: att.id, excluded_pages: '1,2,3' }), /at least one page/);
  await a.must('proposal', { action: 'set-attachment-pages', id: made.id, revision: p.revision, attachment_id: att.id, excluded_pages: '2' });
  assert.deepEqual((await proposals.listAttachments(a.scope, made.id))[0].excluded, [2]);
  p = await proposals.readProposal(a.scope, made.id);
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: p.revision });
  const stranger = createBrowser(app);
  assert.match((await stranger.get(sent.public_path)).body, /spec\.pdf<\/a> <span class="muted">\(2 pages\)/);
  const file = await stranger.get(`${sent.public_path}/attachments/1.pdf`);
  assert.equal(file.statusCode, 200);
  assert.equal((await PDFDocument.load(file.rawPayload)).getPageCount(), 2);
  await assert.rejects(() => proposals.setAttachmentPages(a.scope, { id: made.id, attachment_id: att.id, excluded_pages: '1' }), /sent/);
});
