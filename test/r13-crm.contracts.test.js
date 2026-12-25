// test/r13-crm.contracts.test.js — r13 CRM track (2026-10-06), GHL #31: generic contract templates with merge fields,
// in-person signing (drawn signature + typed name + I agree), and the completion audit certificate (signer, sha256 of the
// IP, timestamps, document sha256). The contract PDF's sha256 is the stored doc_sha256; the certificate PDF is the same
// bytes for a fixed fixture. Templates owner/admin; making and signing need documents.edit; another workspace 404.
// Names are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const contracts = await import('../src/crm/contracts.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId, headers = {}) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/contracts?format=json&project=${projectId}${extra}`;
  return {
    b, userId, projectId,
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (payload) => b.request({ method: 'POST', url: url(), payload, headers }),
    must: async (payload) => { const r = await b.request({ method: 'POST', url: url(), payload, headers }); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
    pdf: (id, which) => b.get(`/crm/contracts/${id}/${which}.pdf?project=${projectId}`),
  };
}
async function tenant(tag) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${tag}-owner@example.com`, password: 'longenough123', workspaceName: `WS ${tag}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CPS Kentucky', `${tag}.example`]);
  const user = async (role, perms = null) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${tag}-${crypto.randomBytes(3).toString('hex')}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
    if (perms) { const ro = await team.createRole({ workspaceId, projectId: p.insertId, userId }, { name: `R ${r.insertId}`, permissions: perms }); await team.setUserRole({ workspaceId, projectId: p.insertId, userId }, { user_id: r.insertId, role_id: ro.id }); }
    return client(r.insertId, workspaceId, p.insertId, { 'user-agent': 'RankHubTest/1.0 (tablet)' });
  };
  return { workspaceId, projectId: p.insertId, owner: client(userId, workspaceId, p.insertId, { 'user-agent': 'RankHubTest/1.0 (tablet)' }), user, scope: { workspaceId, projectId: p.insertId, userId } };
}

test('GHL #31: template with merge fields, contract prepared and signed on the device, certificate with the audit facts', async () => {
  const t = await tenant('ct');
  await q("INSERT INTO crm_custom_values (workspace_id, project_id, value_key, label, value_text) VALUES (?,?,'company_name','Company','CPS Kentucky LLC')", [t.workspaceId, t.projectId]);
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, company) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, 'Paula Manager', 'paula@example.com', 'Oak Plaza Apartments']);
  const member = await t.user('member');
  const viewer = await t.user('viewer');
  // Templates: owner/admin only.
  assert.equal((await member.act({ action: 'save-template', name: 'x', body: 'y' })).statusCode, 403);
  const tpl = await t.owner.must({ action: 'save-template', name: 'Service agreement', category: 'Service agreement', body: 'Agreement between {{custom.company_name}} and {{contact.name}} of {{contact.company}}.' });
  // A member (documents.edit) prepares the contract for the contact; merge fields are frozen into the text.
  const k = await member.must({ action: 'create-contract', template_id: tpl.id, contact_id: c.insertId, title: 'Service agreement: {{contact.company}}' });
  const row = await one('SELECT * FROM crm_contracts WHERE id=?', [k.id]);
  assert.equal(row.body, 'Agreement between CPS Kentucky LLC and Paula Manager of Oak Plaza Apartments.');
  assert.equal(row.title, 'Service agreement: Oak Plaza Apartments');
  assert.equal(row.status, 'draft');
  // The contract PDF: its sha256 is the stored doc_sha256, and it is the same bytes every time.
  const p1 = await t.owner.pdf(k.id, 'contract'); const p2 = await member.pdf(k.id, 'contract');
  assert.equal(p1.statusCode, 200); assert.match(p1.headers['content-type'], /application\/pdf/);
  assert.equal(sha(p1.rawPayload), row.doc_sha256);
  assert.equal(sha(p2.rawPayload), row.doc_sha256);
  // A viewer (documents.view, no documents.edit) reads but cannot sign; another workspace gets 404.
  assert.equal((await viewer.read(`&contract=${k.id}`)).extra.selected.id, k.id);
  assert.equal((await viewer.act({ action: 'sign', contract_id: k.id, typed_name: 'Paula Manager', agree: '1', png: PNG_1PX })).statusCode, 403);
  const other = await tenant('ot');
  assert.equal((await other.owner.act({ action: 'sign', contract_id: k.id, typed_name: 'Paula Manager', agree: '1', png: PNG_1PX })).statusCode, 404);
  assert.equal((await other.owner.pdf(k.id, 'contract')).statusCode, 404);
  // Refusals name what is missing.
  assert.equal((await member.act({ action: 'sign', contract_id: k.id, typed_name: 'Paula Manager', png: PNG_1PX })).statusCode, 400);
  assert.equal((await member.act({ action: 'sign', contract_id: k.id, typed_name: 'Paula Manager', agree: '1', png: 'data:image/png;base64,bm90IGEgcG5n' })).statusCode, 400);
  assert.equal((await t.owner.pdf(k.id, 'certificate')).statusCode, 409, 'no certificate before signing');
  // Sign on the device.
  const signed = await member.must({ action: 'sign', contract_id: k.id, typed_name: 'Paula Manager', signer_email: 'paula@example.com', agree: '1', png: PNG_1PX });
  assert.equal(signed.status, 'signed');
  assert.equal(signed.doc_sha256, row.doc_sha256);
  const after = await one('SELECT * FROM crm_contracts WHERE id=?', [k.id]);
  assert.equal(after.signer_name, 'Paula Manager');
  assert.equal(after.signer_ip_hash, contracts.ipHash('127.0.0.1'), 'a keyed hash of the request IP');
  assert.ok(!JSON.stringify(after).includes('127.0.0.1'), 'the IP itself is not stored');
  assert.equal(after.signer_user_agent, 'RankHubTest/1.0 (tablet)');
  assert.equal((await member.act({ action: 'sign', contract_id: k.id, typed_name: 'Paula Manager', agree: '1', png: PNG_1PX })).statusCode, 409, 'signed once');
  // Certificate page + PDF.
  const view = await t.owner.read(`&contract=${k.id}`);
  assert.equal(view.extra.cert.signer_name, 'Paula Manager');
  assert.equal(view.extra.cert.doc_sha256, row.doc_sha256);
  assert.equal(view.extra.cert.signer_ip_hash, after.signer_ip_hash);
  assert.ok(view.extra.cert.signed_at && view.extra.cert.created_at);
  assert.equal(view.extra.selected.signature_png, undefined, 'no signature bytes in JSON');
  const page = await t.owner.b.get(`/crm/contracts?project=${t.projectId}&contract=${k.id}`);
  assert.match(page.body, /data-certificate/);
  assert.ok(page.body.includes(row.doc_sha256));
  const c1 = await t.owner.pdf(k.id, 'certificate'); const c2 = await t.owner.pdf(k.id, 'certificate');
  assert.equal(c1.statusCode, 200);
  assert.ok(c1.rawPayload.equals(c2.rawPayload), 'certificate PDF is deterministic');
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='contract.signed' AND entity_id=?", [k.id]));
  // The contact's timeline shows the contract.
  const feed = (await t.owner.b.get(`/crm/contacts?format=json&project=${t.projectId}&contact=${c.insertId}&feed=contract`)).json().extra.feed;
  assert.deepEqual(feed.map(i => i.title).sort(), ['Contract prepared', 'Contract signed']);
});

test('GHL #31: contract and certificate PDFs are deterministic bytes for a fixed fixture', async () => {
  const view = { id: 7, title: 'Service agreement', body: 'Agreement between CPS Kentucky LLC and Paula Manager.\n\n1. Services.', created_at: new Date('2026-10-06T14:00:00Z') };
  const a = await contracts.contractPdf(view, { business: 'CPS Kentucky' });
  const b = await contracts.contractPdf(view, { business: 'CPS Kentucky' });
  assert.ok(a.equals(b), 'contract PDF bytes repeat');
  assert.notEqual(sha(a), sha(await contracts.contractPdf({ ...view, body: view.body.replace('Paula', 'Paulo') }, { business: 'CPS Kentucky' })), 'one character changes the hash');
  const cert = { contract_id: 7, title: 'Service agreement', doc_sha256: sha(a), signer_name: 'Paula Manager', signer_email: 'paula@example.com', signer_ip_hash: contracts.ipHash('203.0.113.9'), signer_user_agent: 'RankHubTest/1.0', created_at: '2026-10-06T14:00:00.000Z', signed_at: '2026-10-06T14:05:00.000Z', business: 'CPS Kentucky', signature_png: Buffer.from(PNG_1PX.split(',')[1], 'base64') };
  const c1 = await contracts.certificatePdf(cert);
  const c2 = await contracts.certificatePdf({ ...cert });
  assert.ok(c1.equals(c2), 'certificate PDF bytes repeat for the same fixture');
  assert.match(c1.subarray(0, 8).toString('latin1'), /^%PDF-/);
  assert.notEqual(sha(c1), sha(await contracts.certificatePdf({ ...cert, signer_name: 'Someone Else' })));
});
