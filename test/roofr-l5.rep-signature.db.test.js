// Roofr L5 (2026-11-23, migration 587): RX-w3-38 / RX-w3-39 company representative signature on proposals.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-rep-sig-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const si = await import('../src/field/settings-i.js');
const { clearProfileCache } = await import('../src/field/workspace-profile.js');
const { userProfileFields } = await import('../src/field/settings-core.js');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); clearProfileCache(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, role: 'owner', scope: { workspaceId, projectId, userId, role: 'owner' }, b, must };
}
async function sent(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const r = await proposals.sendProposal(a.scope, { id: made.id });
  return { id: made.id, ...r };
}

test('typed names can be kept or explicitly cleared in a partial profile update', () => {
  assert.equal(userProfileFields({}, { signature_name: 'Keep Name' }).signature_name, 'Keep Name');
  assert.equal(userProfileFields({ signature_name: '' }, { signature_name: 'Clear Name' }).signature_name, null);
  assert.equal(userProfileFields({ signature_name: 'Pat Q' }, {}).signature_name, 'Pat Q');
});

test('off by default: a sent proposal carries no representative signature', async () => {
  const a = await tenant('rep-off@example.com'); const f = await seedRoofr(a);
  const s = await sent(a, f);
  assert.equal((await one('SELECT rep_signature FROM field_proposals WHERE id=?', [s.id])).rep_signature, null);
});

test('on: the typed signature is stamped at send, shown on the customer page, and stays after the name changes', async () => {
  const a = await tenant('rep-on@example.com'); const f = await seedRoofr(a);
  await si.savePreferences(a.scope, { proposal_rep_signature: '1' });
  await si.saveUserProfile(a.scope, { signature_name: 'Riley Rep' });
  const s = await sent(a, f);
  const view = await proposals.readProposal(a.scope, s.id);
  assert.equal(view.rep_signature.name, 'Riley Rep');
  assert.equal(view.rep_signature.user_id, a.userId);
  const page = await createBrowser(app).get(s.public_path);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Company representative/);
  assert.match(page.body, /Riley Rep/);
  await si.saveUserProfile(a.scope, { signature_name: 'Someone Else' });
  assert.equal((await proposals.readProposal(a.scope, s.id)).rep_signature.name, 'Riley Rep', 'stamped once');
  // Unticking the box from the settings form turns it off for proposals sent later.
  const r = await a.b.post('/settings/company', 'part=preferences&preferences_checkboxes=1&units=imperial&currency=USD', { 'content-type': 'application/x-www-form-urlencoded' });
  assert.ok([200, 302, 303].includes(r.statusCode), r.body);
  clearProfileCache();
  const job2 = await a.must('board', { action: 'create', customer_name: 'Lee Second', address: '2 Test Ln' });
  const m2 = await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy, revision) SELECT workspace_id, project_id, ?, source, status, facets, edges, totals, accuracy, 1 FROM field_measures WHERE id=?', [job2.id, f.measure_id]);
  const made2 = await proposals.createProposal(a.scope, { job_id: job2.id, template_id: f.template_id, measure_id: m2.insertId });
  await proposals.sendProposal(a.scope, { id: made2.id });
  assert.equal((await one('SELECT rep_signature FROM field_proposals WHERE id=?', [made2.id])).rep_signature, null);
});

test('the send-time rep_signature update names the request scope', () => {
  const src = fs.readFileSync(new URL('../src/field/proposals.js', import.meta.url), 'utf8');
  const hit = src.match(/UPDATE field_proposals SET rep_signature=\? WHERE[^'`]*/);
  assert.ok(hit, 'expected a field_proposals rep_signature update at send');
  assert.match(hit[0], /workspace_id|project_id/, 'the update must carry the request scope');
});

test('send stamps the representative signature only on the request-scoped proposal', async () => {
  const a = await tenant('rep-scope-a@example.com');
  const b = await tenant('rep-scope-b@example.com');
  const fa = await seedRoofr(a);
  const fb = await seedRoofr(b);
  await si.savePreferences(a.scope, { proposal_rep_signature: '1' });
  await si.saveUserProfile(a.scope, { signature_name: 'Riley Rep' });
  await si.savePreferences(b.scope, { proposal_rep_signature: '1' });
  await si.saveUserProfile(b.scope, { signature_name: 'Blake Other' });
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [fb.catalog['Ridge vent']]);
  const draftB = await proposals.createProposal(b.scope, { job_id: fb.job.id, template_id: fb.template_id, measure_id: fb.measure_id });
  await assert.rejects(() => proposals.readProposal(a.scope, draftB.id), { statusCode: 404 });
  await assert.rejects(() => proposals.sendProposal(a.scope, { id: draftB.id }), { statusCode: 404 });
  assert.equal((await proposals.listProposals(a.scope, {})).some((row) => row.id === Number(draftB.id)), false, 'another workspace proposal is not listed');
  const stampSql = fs.readFileSync(new URL('../src/field/proposals.js', import.meta.url), 'utf8').match(/UPDATE field_proposals SET rep_signature=\? WHERE[^'`]*/)[0];
  const params = [JSON.stringify({ user_id: a.userId, name: 'Riley Rep', company: 'Wrong Co' }), draftB.id, a.scope.workspaceId, a.scope.projectId];
  const crossed = await q(stampSql, params.slice(0, (stampSql.match(/\?/g) || []).length));
  assert.equal(Number(crossed.affectedRows), 0);
  assert.equal((await one('SELECT rep_signature FROM field_proposals WHERE id=?', [draftB.id])).rep_signature, null, 'another workspace is untouched');
  const sa = await sent(a, fa);
  assert.equal((await proposals.readProposal(a.scope, sa.id)).rep_signature.name, 'Riley Rep');
  await proposals.sendProposal(b.scope, { id: draftB.id });
  assert.equal((await proposals.readProposal(b.scope, draftB.id)).rep_signature.name, 'Blake Other');
  assert.equal((await proposals.readProposal(a.scope, sa.id)).rep_signature.name, 'Riley Rep');
});


async function textOfPdf(bytes) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: true });
  const doc = await task.promise, text = [];
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      text.push(...content.items.map(item => item.str || ''));
    }
  } finally { await task.destroy(); }
  return text.join(' ');
}

test('the company form selects the job owner, freezes the caption on unsigned and signed PDFs, and ignores future profile edits', async () => {
  const a = await tenant('rep-pdf@example.com'), f = await seedRoofr(a);
  const owner = await q("INSERT INTO users (workspace_id,email,name,role,password_hash) VALUES (?,'test-owner@example.com','Avery Fields','member','test')", [a.workspaceId]);
  await q('UPDATE field_jobs SET owner_user_id=? WHERE id=? AND workspace_id=? AND project_id=?', [owner.insertId, f.job.id, a.workspaceId, a.projectId]);
  const prefs = await a.b.post('/settings/company', 'part=preferences&preferences_checkboxes=1&proposal_rep_signature=1', { 'content-type': 'application/x-www-form-urlencoded' });
  assert.equal(prefs.statusCode, 303, prefs.body);
  const own = await a.b.post('/account/profile?format=json', { signature_name: 'Sender Person' });
  assert.equal(own.statusCode, 200);
  const proposal = await sent(a, f);
  const customer = createBrowser(app);
  const publicView = async () => (await customer.get(proposal.public_path + '?format=json')).json();
  const rep = (await publicView()).rep_signature;
  assert.deepEqual(rep, { text: 'Avery Fields', company: 'Brand' }, 'uses the job owner account name if no typed name was saved');
  const files = () => one('SELECT pdf_path, signed_pdf_path FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [proposal.id, a.workspaceId, a.projectId]);
  assert.match(await textOfPdf(await proposals.readStored((await files()).pdf_path)), /Avery Fields, Brand \(typed signature\)/);
  await q('UPDATE users SET name=? WHERE id=? AND workspace_id=?', ['Renamed Rep', owner.insertId, a.workspaceId]);
  await q('UPDATE projects SET name=? WHERE id=? AND workspace_id=?', ['Renamed Company', a.projectId, a.workspaceId]);
  assert.deepEqual((await publicView()).rep_signature, rep);
  const sign = await customer.post(proposal.public_path + '/sign?format=json', { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: proposal.pdf_sha256 });
  assert.equal(sign.statusCode, 200, sign.body);
  let file;
  for (let i = 0; i < 60 && !file; i++) {
    file = (await files()).signed_pdf_path;
    if (!file) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(file, 'a signed PDF was persisted');
  const signedText = await textOfPdf(await proposals.readStored(file));
  assert.match(signedText, /Avery Fields, Brand \(typed signature\)/);
  assert.doesNotMatch(signedText, /Renamed Rep/);
});
