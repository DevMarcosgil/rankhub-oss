// test/field.proposal-cosigner.db.test.js - Roofr RX-w8-01 (2026-11-27): the co-signer card. A co-signer is an existing CRM
// contact of the same workspace and project, or a new contact made from the card (no automation); the proposal keeps the
// name and email copied from it. The co-signer signs after the customer, enforced on the server. Same harness as
// test/r12-sales.proposals.test.js. Synthetic data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-cosigner-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');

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
const addContact = async (t, name, email, phone = '') => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, source) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, name, email, phone, 'manual'])).insertId);
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  return { id: made.id, rev: 1 };
}
const cosRow = async (id) => { const r = await one('SELECT cosigner_name, cosigner_email, cosigner_contact_id FROM field_proposals WHERE id=?', [id]); return { ...r, cosigner_contact_id: r.cosigner_contact_id == null ? null : Number(r.cosigner_contact_id) }; };

test('RX-w8-01 pick an existing contact: name and email are copied, the contact id is stored; a typed edit ends the link; a blank name clears it', async () => {
  const a = await tenant('cs1@example.com'); const f = await seedRoofr(a); const d = await draft(a, f);
  const cid = await addContact(a, 'Robin Example', 'robin@example.com');
  let r = await proposals.updateProposal(a.scope, { id: d.id, revision: d.rev, cosigner_contact_id: String(cid) });
  assert.deepEqual(await cosRow(d.id), { cosigner_name: 'Robin Example', cosigner_email: 'robin@example.com', cosigner_contact_id: cid });
  const p = await proposals.readProposal(a.scope, d.id);
  assert.deepEqual(p.cosigner, { name: 'Robin Example', email: 'robin@example.com', contact_id: cid });
  // The page posts the id again with the unchanged name: the link stays.
  r = await proposals.updateProposal(a.scope, { id: d.id, revision: r.revision, cosigner_contact_id: String(cid), cosigner_name: 'robin example', cosigner_email: 'robin@example.com' });
  assert.equal((await cosRow(d.id)).cosigner_contact_id, cid);
  // The name edited by hand after picking: the typed name wins and the link ends.
  r = await proposals.updateProposal(a.scope, { id: d.id, revision: r.revision, cosigner_contact_id: String(cid), cosigner_name: 'Robin Q Example', cosigner_email: 'robin@example.com' });
  assert.deepEqual(await cosRow(d.id), { cosigner_name: 'Robin Q Example', cosigner_email: 'robin@example.com', cosigner_contact_id: null });
  r = await proposals.updateProposal(a.scope, { id: d.id, revision: r.revision, cosigner_contact_id: String(cid) });
  r = await proposals.updateProposal(a.scope, { id: d.id, revision: r.revision, cosigner_contact_id: String(cid), cosigner_name: '', cosigner_email: '' });
  assert.deepEqual(await cosRow(d.id), { cosigner_name: null, cosigner_email: null, cosigner_contact_id: null });
  // An update that does not mention the co-signer keeps it.
  r = await proposals.updateProposal(a.scope, { id: d.id, revision: r.revision, cosigner_contact_id: String(cid) });
  await proposals.updateProposal(a.scope, { id: d.id, revision: r.revision, intro: 'Hello' });
  assert.equal((await cosRow(d.id)).cosigner_contact_id, cid);
});

test('RX-w8-01 tenant isolation: a contact of another workspace or another project is refused (404) and nothing is stored; search never crosses', async () => {
  const a = await tenant('cs2a@example.com'); const b = await tenant('cs2b@example.com'); const f = await seedRoofr(a); const d = await draft(a, f);
  const other = await addContact(b, 'Zed Foreign', 'zed@example.com');
  await assert.rejects(proposals.updateProposal(a.scope, { id: d.id, revision: d.rev, cosigner_contact_id: String(other) }), { statusCode: 404 });
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  const sameWsOtherProject = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, source) VALUES (?,?,?,?,?)', [a.workspaceId, p2, 'Wren Elsewhere', 'wren@example.com', 'manual'])).insertId);
  await assert.rejects(proposals.updateProposal(a.scope, { id: d.id, revision: d.rev, cosigner_contact_id: String(sameWsOtherProject) }), { statusCode: 404 });
  const deleted = await addContact(a, 'Gone Person', 'gone@example.com'); await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=?', [deleted]);
  await assert.rejects(proposals.updateProposal(a.scope, { id: d.id, revision: d.rev, cosigner_contact_id: String(deleted) }), { statusCode: 404 });
  assert.deepEqual(await cosRow(d.id), { cosigner_name: null, cosigner_email: null, cosigner_contact_id: null });
  assert.deepEqual(await proposals.searchCosigners(a.scope, 'Zed'), []);
  assert.deepEqual(await proposals.searchCosigners(a.scope, 'Wren'), []);
  assert.deepEqual(await proposals.searchCosigners(a.scope, 'R'), [], 'fewer than 2 characters finds nothing');
  await addContact(a, 'Robin Example', 'robin@example.com');
  assert.deepEqual((await proposals.searchCosigners(a.scope, 'robin')).map(c => c.name), ['Robin Example']);
  // Another tenant's staff cannot edit this proposal's co-signer either.
  await assert.rejects(proposals.updateProposal(b.scope, { id: d.id, revision: d.rev, cosigner_new_name: 'Intruder Person' }), { statusCode: 404 });
});

test('RX-w8-01 create a contact from the card: made once, scoped to the project, email reuse links the existing contact, the job customer is refused', async () => {
  const a = await tenant('cs3@example.com'); const f = await seedRoofr(a); const d = await draft(a, f);
  await assert.rejects(proposals.updateProposal(a.scope, { id: d.id, revision: d.rev, cosigner_new_name: 'X' }), { statusCode: 400 });
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=?', [a.workspaceId])).n);
  const r = await proposals.updateProposal(a.scope, { id: d.id, revision: d.rev, cosigner_new_name: 'Lee New', cosigner_new_email: 'Lee@Example.com', cosigner_new_phone: '859-555-0100' });
  const c = await one('SELECT id, workspace_id, project_id, name, email, phone FROM crm_contacts WHERE email=?', ['lee@example.com']);
  assert.deepEqual([Number(c.workspace_id), Number(c.project_id), c.name, c.phone], [a.workspaceId, a.projectId, 'Lee New', '859-555-0100']);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=?', [a.workspaceId])).n), before + 1);
  assert.deepEqual(await cosRow(d.id), { cosigner_name: 'Lee New', cosigner_email: 'lee@example.com', cosigner_contact_id: Number(c.id) });
  // The same email again links the contact; no second contact.
  const r2 = await proposals.updateProposal(a.scope, { id: d.id, revision: r.revision, cosigner_new_name: 'Lee Again', cosigner_new_email: 'lee@example.com' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=?', [a.workspaceId])).n), before + 1);
  // The job's own customer cannot be the co-signer.
  const job = await one('SELECT contact_id FROM field_jobs WHERE id=?', [f.job.id]);
  if (job.contact_id) await assert.rejects(proposals.updateProposal(a.scope, { id: d.id, revision: r2.revision, cosigner_contact_id: String(job.contact_id) }), { statusCode: 400 });
});

test('RX-w8-01 the co-signer signs after the customer: refused on the server before the customer signs (by name and by email), page shows the line as waiting, no extra data leaks', async () => {
  const a = await tenant('cs4@example.com'); const f = await seedRoofr(a); const d = await draft(a, f);
  const cid = await addContact(a, 'Robin Example', 'robin@example.com');
  const r0 = await proposals.updateProposal(a.scope, { id: d.id, revision: d.rev, cosigner_contact_id: String(cid) });
  const sent = await proposals.sendProposal(a.scope, { id: d.id, revision: r0.revision });
  const v = visitor();
  const sign = (extra) => v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256, ...extra });
  const html = await v.get(sent.public_path);
  assert.match(html.body, /Co-signer signature, Robin Example: <strong>waiting for the customer to sign/);
  assert.match(html.body, /The customer signs first, then the co-signer/);
  assert.doesNotMatch(html.body, /robin@example\.com/, 'the co-signer email is not on the public page');
  assert.doesNotMatch(html.body, /cosigner_contact_id/);
  const j = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.deepEqual(j.cosigner, { name: 'Robin Example' });
  let r = await sign({ name: 'robin example', email: '' }); assert.equal(r.statusCode, 409); assert.match(r.json().error, /signs after the customer/);
  r = await sign({ name: 'Someone Else', email: 'ROBIN@example.com' }); assert.equal(r.statusCode, 409);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 0, 'a refused co-signer signature stores nothing');
  assert.equal((await proposals.readProposal(a.scope, d.id)).status, 'viewed', 'refused signatures leave the proposal as the customer left it (opened = viewed)');
  r = await sign({}); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().status, 'partially_signed');
  const after = await v.get(sent.public_path);
  assert.match(after.body, /Co-signer signature, Robin Example: <strong>ready to sign below/);
  r = await sign({ name: 'Robin Example', email: 'robin@example.com', option: '' }); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().status, 'signed');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_signatures')).n), 2);
});

test('RX-w8-01 a proposal with a typed co-signer (no contact link) keeps working: the customer signs, then the co-signer completes', async () => {
  const a = await tenant('cs5@example.com'); const f = await seedRoofr(a); const d = await draft(a, f);
  const r0 = await proposals.updateProposal(a.scope, { id: d.id, revision: d.rev, cosigner_name: 'Robin Example', cosigner_email: 'robin@example.com' });
  assert.equal((await cosRow(d.id)).cosigner_contact_id, null);
  const sent = await proposals.sendProposal(a.scope, { id: d.id, revision: r0.revision });
  const v = visitor();
  const sign = (extra) => v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256, ...extra });
  assert.equal((await sign({})).json().status, 'partially_signed');
  assert.equal((await sign({ name: 'Robin Example', option: '' })).json().status, 'signed');
});
