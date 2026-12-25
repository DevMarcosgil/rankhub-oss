// test/field.rep-signature.db.test.js - Roofr RX-w3-39 ("Your signature") and RX-w3-38 (company representative signatures on
// future proposals), migration 508. A user's signature is typed text per user per workspace; the team setting is owner/admin
// only; a proposal stores the choice (and the job's sales rep) when it is created. Same harness as
// test/field.proposal-cosigner.db.test.js. Synthetic data only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-repsig-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { can } = await import('../src/security.js');
const proposals = await import('../src/field/proposals.js');
const repSig = await import('../src/field/rep-signature.js');
const pdfMod = await import('../src/field/pdf.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function login({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must, read };
}
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return login({ workspaceId, userId, projectId: p.insertId });
}
async function teammate(a, email, role = 'member') {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], role]);
  return login({ workspaceId: a.workspaceId, userId: u.insertId, projectId: a.projectId });
}
const visitor = () => createBrowser(app);
const mySig = (t) => one('SELECT typed_text FROM field_user_signatures WHERE workspace_id=? AND user_id=?', [t.workspaceId, t.userId]).then(r => r?.typed_text ?? null);
const settingOn = async (t) => (await one('SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k=?', [t.workspaceId, repSig.SETTING_KEY]))?.v ?? null;
const setRep = (a, jobId, userId) => q("INSERT INTO field_job_people (workspace_id, project_id, job_id, role, user_id, name, position) VALUES (?,?,?,'sales_rep',?,?,0)", [a.workspaceId, a.projectId, jobId, userId, 'Rep Person']);
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return (await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id })).id;
}
const sendIt = (a, id) => proposals.sendProposal(a.scope, { id, revision: 1 });
const flags = async (id) => { const r = await one('SELECT rep_signature_on, rep_signature_user_id FROM field_proposals WHERE id=?', [id]); return { on: Number(r.rep_signature_on), user: r.rep_signature_user_id == null ? null : Number(r.rep_signature_user_id) }; };

test('RX-w3-39 save and read your own signature; blank removes it; length cap and markup refused', async () => {
  const a = await tenant('rs1@example.com');
  assert.equal(await repSig.getMySignature(a.scope), null);
  const saved = await a.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: '  Alex   Rivera ' });
  assert.equal(saved.signature_text, 'Alex Rivera');
  assert.equal(await mySig(a), 'Alex Rivera');
  const page = await a.read('settings', '&tab=signature');
  assert.equal(page.extra.signature.mine, 'Alex Rivera');
  assert.equal(page.extra.signature.max, 80);
  const html = await a.b.get(`/field/settings?project=${a.projectId}&tab=signature`);
  assert.match(html.body, /Your signature/); assert.match(html.body, /Alex Rivera/);
  for (const bad of ['A', 'x'.repeat(81), '<script>alert(1)</script>', 'Alex <b>Rivera</b>', 'Alex"; DROP TABLE users;--']) {
    const r = await a.act('settings', { action: 'save-my-signature', tab: 'signature', signature_text: bad });
    assert.equal(r.statusCode, 400, `${bad} refused`);
  }
  assert.equal(await mySig(a), 'Alex Rivera', 'a refused save changes nothing');
  assert.equal((await a.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'x'.repeat(80).replace(/x/g, 'a') })).signature_text.length, 80);
  await a.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: '' });
  assert.equal(await mySig(a), null);
});

test('RX-w3-39 a user edits only their own signature: a user_id in the request is ignored, and another workspace keeps its own', async () => {
  const a = await tenant('rs2a@example.com'); const b = await tenant('rs2b@example.com');
  const m = await teammate(a, 'rs2m@example.com');
  await a.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'Owner Person' });
  await b.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'Other Tenant' });
  await m.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'Member Person', user_id: String(a.userId), workspace_id: String(b.workspaceId) });
  assert.equal(await mySig(a), 'Owner Person', 'the owner row is not touched by the member');
  assert.equal(await mySig(m), 'Member Person');
  assert.equal(await mySig(b), 'Other Tenant');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_user_signatures')).n), 3);
  await m.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: '' });
  assert.equal(await mySig(a), 'Owner Person', 'clearing is also only your own');
  assert.equal(await mySig(m), null);
});

test('RX-w3-38 the team setting is owner/admin only: a member gets 403 and nothing changes; an API key never counts as admin', async () => {
  const a = await tenant('rs3@example.com'); const m = await teammate(a, 'rs3m@example.com'); const adm = await teammate(a, 'rs3adm@example.com', 'admin');
  assert.equal(await settingOn(a), null);
  assert.equal((await m.act('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' })).statusCode, 403);
  assert.equal(await settingOn(a), null, 'unchanged');
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' });
  assert.equal(await settingOn(a), '1');
  assert.equal((await a.read('settings', '&tab=signature')).extra.signature.rep_on, true);
  assert.equal((await m.act('settings', { action: 'set-rep-signatures', tab: 'signature', on: '0' })).statusCode, 403);
  assert.equal(await settingOn(a), '1');
  await adm.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '0' });
  assert.equal(await settingOn(a), '0');
  assert.equal(can({ kind: 'api-key', user: { role: 'owner' }, scopes: ['read', 'run', 'write', 'publish'] }, 'admin'), false);
  assert.equal(can({ kind: 'session', user: { role: 'owner' } }, 'admin'), true);
});

test('RX-w3-38 a proposal created with the setting on shows the rep signature on the public page (HTML and JSON); the PDF builds', async () => {
  const a = await tenant('rs4@example.com'); const f = await seedRoofr(a);
  const rep = await teammate(a, 'rs4rep@example.com');
  await rep.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'Riley Rep' });
  await setRep(a, f.job.id, rep.userId);
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' });
  const id = await draft(a, f);
  assert.deepEqual(await flags(id), { on: 1, user: rep.userId });
  const sent = await sendIt(a, id);
  const v = visitor();
  const html = await v.get(sent.public_path);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /id="rep-signature"/); assert.match(html.body, /Company representative/);
  assert.match(html.body, /<p class="script">Riley Rep<\/p>/);
  const j = (await v.get(`${sent.public_path}?format=json`)).json();
  assert.equal(j.rep_signature.text, 'Riley Rep');
  assert.ok(j.rep_signature.company === null || typeof j.rep_signature.company === 'string');
  assert.equal(Object.keys(j).includes('rep_signature_user_id'), false, 'the rep login id never leaves');
  // The PDF (unsigned and signed) builds with the block.
  const view = await proposals.readProposal(a.scope, id);
  assert.equal(view.rep_signature.text, 'Riley Rep');
  const bytes = Buffer.from(await pdfMod.proposalPdf(await proposals.withPdfBusiness(a.scope, view), { signed: false, at: new Date('2026-11-27T12:00:00Z') }));
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  const without = Buffer.from(await pdfMod.proposalPdf({ ...(await proposals.withPdfBusiness(a.scope, view)), rep_signature: null }, { signed: false, at: new Date('2026-11-27T12:00:00Z') }));
  assert.notEqual(bytes.length, without.length, 'the representative block adds content');
  const r = await v.post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  let row = await one('SELECT signed_pdf_path, pdf_error FROM field_proposals WHERE id=?', [id]);
  for (let i = 0; i < 40 && !row.signed_pdf_path && !row.pdf_error; i++) { await new Promise(res => setTimeout(res, 50)); row = await one('SELECT signed_pdf_path, pdf_error FROM field_proposals WHERE id=?', [id]); } // the PDF renders after the commit
  assert.ok(row.signed_pdf_path, 'signed PDF stored'); assert.equal(row.pdf_error, null);
  assert.match((await v.get(sent.public_path)).body, /Riley Rep/, 'still shown once signed');
});

test('RX-w3-38 setting off at creation shows nothing; turning it on later does not change that proposal', async () => {
  const a = await tenant('rs5@example.com'); const f = await seedRoofr(a);
  const rep = await teammate(a, 'rs5rep@example.com');
  await rep.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'Riley Rep' });
  await setRep(a, f.job.id, rep.userId);
  const id = await draft(a, f);
  assert.deepEqual(await flags(id), { on: 0, user: null });
  const sent = await sendIt(a, id);
  const v = visitor();
  const page = async () => (await v.get(sent.public_path)).body;
  assert.doesNotMatch(await page(), /rep-signature/); assert.doesNotMatch(await page(), /Riley Rep/);
  assert.equal((await v.get(`${sent.public_path}?format=json`)).json().rep_signature, null);
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' });
  assert.doesNotMatch(await page(), /Riley Rep/, 'an existing proposal is not changed by turning the setting on');
  assert.equal((await proposals.readProposal(a.scope, id)).rep_signature, null);
});

test('RX-w3-38 turning the setting off later keeps an existing proposal unchanged; a new one made after is empty', async () => {
  const a = await tenant('rs6@example.com'); const f = await seedRoofr(a);
  const rep = await teammate(a, 'rs6rep@example.com');
  await rep.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'Riley Rep' });
  await setRep(a, f.job.id, rep.userId);
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' });
  const id = await draft(a, f); const sent = await sendIt(a, id);
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '0' });
  const v = visitor();
  assert.match((await v.get(sent.public_path)).body, /Riley Rep/, 'the existing proposal keeps its representative');
  assert.deepEqual(await flags(id), { on: 1, user: rep.userId });
  const id2 = await draft(a, f);
  assert.deepEqual(await flags(id2), { on: 0, user: null });
});

test('RX-w3-38 no saved signature or no sales rep login: nothing shown and no placeholder name', async () => {
  const a = await tenant('rs7@example.com'); const f = await seedRoofr(a);
  const rep = await teammate(a, 'rs7rep@example.com');
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' });
  // No sales rep on the job at all.
  const none = await draft(a, f);
  assert.deepEqual(await flags(none), { on: 1, user: null });
  // A rep with no saved signature.
  await setRep(a, f.job.id, rep.userId);
  const noSig = await draft(a, f);
  assert.deepEqual(await flags(noSig), { on: 1, user: rep.userId });
  const sent = await sendIt(a, noSig);
  const v = visitor(); const body = (await v.get(sent.public_path)).body;
  assert.doesNotMatch(body, /rep-signature/); assert.doesNotMatch(body, /Company representative/);
  assert.equal((await v.get(`${sent.public_path}?format=json`)).json().rep_signature, null);
  // Once the rep saves one, the stored choice shows it.
  await rep.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'Riley Rep' });
  assert.match((await v.get(sent.public_path)).body, /Riley Rep/);
});

test('RX-w3-38 tenant isolation: a login of another workspace on the job is never used, and another workspace signature never shows', async () => {
  const a = await tenant('rs8a@example.com'); const b = await tenant('rs8b@example.com'); const f = await seedRoofr(a);
  await b.must('settings', { action: 'save-my-signature', tab: 'signature', signature_text: 'Foreign Person' });
  await setRep(a, f.job.id, b.userId); // a people row that names a user of another workspace
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' });
  const id = await draft(a, f);
  assert.deepEqual(await flags(id), { on: 1, user: null }, 'a foreign login is not a representative');
  // Even if the stored user id were forced to a foreign user, the lookup is by this workspace and finds nothing.
  await q('UPDATE field_proposals SET rep_signature_user_id=? WHERE id=?', [b.userId, id]);
  assert.equal((await proposals.readProposal(a.scope, id)).rep_signature, null);
  const sent = await sendIt(a, id);
  assert.doesNotMatch((await visitor().get(sent.public_path)).body, /Foreign Person/);
  // The setting is per workspace: B turning it on does not affect A's new proposals.
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '0' });
  await b.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' });
  assert.deepEqual(await flags(await draft(a, f)), { on: 0, user: null });
  assert.equal(await settingOn(a), '0');
});

test('RX-w3-38 the sales assignment is the fallback when the job has no sales rep person; typed text is escaped on the page', async () => {
  const a = await tenant('rs9@example.com'); const f = await seedRoofr(a);
  const rep = await teammate(a, 'rs9rep@example.com');
  await q("INSERT INTO field_job_assignments (workspace_id, project_id, job_id, user_id, role_label) VALUES (?,?,?,?,'sales')", [a.workspaceId, a.projectId, f.job.id, rep.userId]);
  await a.must('settings', { action: 'set-rep-signatures', tab: 'signature', on: '1' });
  const id = await draft(a, f);
  assert.deepEqual(await flags(id), { on: 1, user: rep.userId });
  // A row written around the API (a legacy value) still never reaches the page as markup.
  await q('INSERT INTO field_user_signatures (workspace_id, user_id, typed_text) VALUES (?,?,?)', [a.workspaceId, rep.userId, '<b>Rep</b> & "Co"']);
  const sent = await sendIt(a, id);
  const body = (await visitor().get(sent.public_path)).body;
  assert.match(body, /&lt;b&gt;Rep&lt;\/b&gt; &amp; &#34;Co&#34;/);
  assert.doesNotMatch(body, /<b>Rep<\/b>/);
  const view = await proposals.readProposal(a.scope, id);
  const pdf = await pdfMod.proposalPdf(await proposals.withPdfBusiness(a.scope, view), { signed: false, at: new Date('2026-11-27T12:00:00Z') });
  assert.equal(Buffer.from(pdf).subarray(0, 5).toString(), '%PDF-', 'odd characters never break the PDF');
});

test('migration 508 is additive and replays safely', async () => {
  const sql = fs.readFileSync(path.join(process.cwd(), 'migrations', '508_rep_signatures.sql'), 'utf8');
  assert.match(sql, /^-- resumable/);
  assert.doesNotMatch(sql.replace(/ON UPDATE CURRENT_TIMESTAMP\(3\)/gi, ''), /\b(DROP|DELETE|TRUNCATE|UPDATE)\b/i);
  const cols = (await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_proposals' AND column_name IN ('rep_signature_on','rep_signature_user_id')")).map(r => r.c || r.COLUMN_NAME).sort();
  assert.deepEqual(cols, ['rep_signature_on', 'rep_signature_user_id']);
});
