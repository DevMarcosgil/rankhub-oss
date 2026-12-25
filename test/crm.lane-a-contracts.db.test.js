// test/crm.lane-a-contracts.db.test.js - GHL parity lane A (2026-11-13), contracts: D-A1-144 several signers with roles and order,
// D-A1-146 the activity timeline, D-A1-149 share a template with another project, GHL-195 pay the contract's invoice right after signing.
// Every flag defaults off. Run alone: TEST_DATABASE_URL=.../rankhub_test_lane_a node --test test/crm.lane-a-contracts.db.test.js.
// Names, addresses and prices are example fixtures; nothing is emailed, texted or charged.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const items = await import('../src/crm/pay-contract-w61.js');
const sg = await import('../src/crm/contract-signers-w64d.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { setFlags(false); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); setFlags(false); });

const FLAGS = ['docMultiSigner', 'docTimeline', 'docTemplateShare', 'contractPayNow'];
const setFlags = (on) => { for (const f of FLAGS) config.crm[f] = on; };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/contracts?format=json&project=${projectId}${extra}`;
  return {
    b, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId },
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); },
    act: (payload) => b.post(url(), payload),
    must: async (payload) => { const r = await b.post(url(), payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; },
  };
}
async function tenant(tag) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${tag}-owner@example.com`, password: 'longenough123', workspaceName: `WS ${tag}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `${tag}.example`]);
  const user = async (role, perms = null) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${tag}-${crypto.randomBytes(3).toString('hex')}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
    if (perms) { const ro = await team.createRole({ workspaceId, projectId: p.insertId, userId }, { name: `R ${r.insertId}`, permissions: perms }); await team.setUserRole({ workspaceId, projectId: p.insertId, userId }, { user_id: r.insertId, role_id: ro.id }); }
    return client(r.insertId, workspaceId, p.insertId);
  };
  return { workspaceId, projectId: p.insertId, userId, owner: client(userId, workspaceId, p.insertId), user };
}
let seq = 0;
async function prepared(t, { body = 'Roof replacement agreement for {{contact.name}}.' } = {}) {
  const tpl = await t.owner.must({ action: 'save-template', name: 'Roofing contract', body, category: 'Roofing' });
  const cid = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Ann Homeowner', `ann${++seq}@example.com`])).insertId);
  const k = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: cid });
  return { tpl, k, cid };
}
const TWO = { signer_role_0: 'Homeowner', signer_name_0: 'Ann Homeowner', signer_email_0: 'ann@example.com', signer_role_1: 'Co-owner', signer_name_1: 'Bob Coowner' };
const tokenOf = (link) => link.split('/ct/')[1];
const sign = (token, name) => createBrowser(app).post(`/ct/${token}`, { typed_name: name, agree: '1' }, { accept: 'application/json' });

test('lane A contracts: flags off, the actions do not exist and the page has no lane A data', async () => {
  const t = await tenant('off');
  const { k, tpl } = await prepared(t);
  assert.equal((await t.owner.act({ action: 'save-signers', contract_id: k.id, ...TWO })).statusCode, 404);
  assert.equal((await t.owner.act({ action: 'make-signer-links', contract_id: k.id })).statusCode, 404);
  assert.equal((await t.owner.act({ action: 'share-template', template_id: tpl.id, to_project_id: t.projectId })).statusCode, 404);
  const page = await t.owner.read(`&contract=${k.id}`);
  assert.equal(page.extra.w64d, undefined);
  assert.equal((await sg.contractTimeline(t.owner.scope, k.id)).length, 0, 'timeline off: nothing read');
});

test('D-A1-144: two signers sign in order from their own links; the contract is signed when the last one signs', async () => {
  setFlags(true);
  const t = await tenant('two');
  const { k } = await prepared(t);
  await t.owner.must({ action: 'save-signers', contract_id: k.id, ...TWO });
  const page = await t.owner.read(`&contract=${k.id}`);
  assert.deepEqual(page.extra.w64d.signers.map((s) => [s.position, s.role, s.name, s.status]), [[0, 'Homeowner', 'Ann Homeowner', 'pending'], [1, 'Co-owner', 'Bob Coowner', 'pending']]);
  // the one-signer ways are closed for this contract
  assert.equal((await t.owner.act({ action: 'sign', contract_id: k.id, typed_name: 'Ann Homeowner', agree: '1' })).statusCode, 409);
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 409);
  const made = await t.owner.must({ action: 'make-signer-links', contract_id: k.id });
  assert.equal(made.links.length, 2);
  const [ann, bob] = made.links.map((l) => tokenOf(l.link));
  const bobView = await createBrowser(app).get(`/ct/${bob}`, { accept: 'application/json' });
  assert.deepEqual(bobView.json().signer, { number: 2, of: 2, status: 'pending', turn: false });
  const html = await createBrowser(app).get(`/ct/${bob}`);
  assert.match(html.body, /Ann Homeowner \(Homeowner\) signs first/);
  const early = await sign(bob, 'Bob Coowner');
  assert.equal(early.statusCode, 409, early.body);
  const first = await sign(ann, 'Ann Homeowner');
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().contract_status, 'draft');
  assert.equal((await sign(ann, 'Ann Homeowner')).statusCode, 409, 'a signer signs once');
  const last = await sign(bob, 'Bob Coowner');
  assert.equal(last.statusCode, 200, last.body);
  assert.equal(last.json().contract_status, 'signed');
  const row = await one('SELECT status, signer_name, signer_email FROM crm_contracts WHERE id=?', [k.id]);
  assert.deepEqual({ ...row }, { status: 'signed', signer_name: 'Ann Homeowner and Bob Coowner', signer_email: 'ann@example.com' });
  const after = await t.owner.read(`&contract=${k.id}`);
  assert.equal(after.extra.cert.signers.length, 2);
  assert.equal(after.extra.cert.signers[1].role, 'Co-owner');
  const pdf = await t.owner.b.get(`/crm/contracts/${k.id}/certificate.pdf?project=${t.projectId}`);
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await t.owner.act({ action: 'save-signers', contract_id: k.id, ...TWO })).statusCode, 409, 'signed: the list is fixed');
});

test('D-A1-144: the list changes only while no signer link is open; members need documents.edit; another workspace gets 404', async () => {
  setFlags(true);
  const t = await tenant('rules');
  const other = await tenant('rules-other');
  const { k } = await prepared(t);
  await t.owner.must({ action: 'save-signers', contract_id: k.id, ...TWO });
  await t.owner.must({ action: 'make-signer-links', contract_id: k.id });
  assert.equal((await t.owner.act({ action: 'save-signers', contract_id: k.id, signer_name_0: 'Cy Single' })).statusCode, 409);
  await t.owner.must({ action: 'revoke-links', contract_id: k.id });
  await t.owner.must({ action: 'save-signers', contract_id: k.id, signer_name_0: 'Cy Single' });
  assert.equal((await sg.listSigners(t.owner.scope, k.id)).length, 1);
  const viewer = await t.user('member', ['documents.view']);
  assert.equal((await viewer.act({ action: 'save-signers', contract_id: k.id, ...TWO })).statusCode, 403);
  assert.equal((await other.owner.act({ action: 'save-signers', contract_id: k.id, ...TWO })).statusCode, 404);
  assert.equal((await t.owner.act({ action: 'save-signers', contract_id: k.id, signer_name_0: 'Ann', signer_email_0: 'not-an-email' })).statusCode, 400);
  // empty every row: back to one signer, and the one-signer link works again
  await t.owner.must({ action: 'save-signers', contract_id: k.id });
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 200);
});

test('D-A1-146: the timeline lists prepared, sent, opened and signed in time order', async () => {
  setFlags(true);
  const t = await tenant('time');
  const { k } = await prepared(t);
  const r = await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const token = tokenOf(r.json().result.link);
  await createBrowser(app).get(`/ct/${token}`);
  assert.equal((await sign(token, 'Ann Homeowner')).statusCode, 200);
  const page = await t.owner.read(`&contract=${k.id}`);
  assert.deepEqual(page.extra.w64d.events.map((e) => e.what), ['Prepared', 'Sent', 'Opened', 'Signed']);
  assert.match(page.extra.w64d.events[2].detail, /opened 1 time/);
  const other = await tenant('time-other');
  await assert.rejects(sg.contractTimeline(other.owner.scope, k.id), { statusCode: 404 });
});

test('D-A1-149: an owner copies a template to another project of the same workspace, never to another workspace', async () => {
  setFlags(true);
  const t = await tenant('share');
  const other = await tenant('share-other');
  const { tpl } = await prepared(t);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Acme Property Group', 'share2.example'])).insertId);
  const page = await t.owner.read('&tab=templates');
  assert.deepEqual(page.extra.w64d.projects.map((p) => p.name), ['Acme Property Group']);
  const out = await t.owner.must({ action: 'share-template', template_id: tpl.id, to_project_id: p2 });
  const copy = await one('SELECT workspace_id, project_id, name, body FROM crm_contract_templates WHERE id=?', [out.id]);
  assert.deepEqual({ ...copy }, { workspace_id: t.workspaceId, project_id: p2, name: 'Roofing contract', body: 'Roof replacement agreement for {{contact.name}}.' });
  assert.equal((await t.owner.act({ action: 'share-template', template_id: tpl.id, to_project_id: other.projectId })).statusCode, 404);
  assert.equal((await t.owner.act({ action: 'share-template', template_id: tpl.id, to_project_id: t.projectId })).statusCode, 400);
  const member = await t.user('member', ['documents.view', 'documents.edit']);
  assert.equal((await member.act({ action: 'share-template', template_id: tpl.id, to_project_id: p2 })).statusCode, 403);
});

test('GHL-195: with a product on the contract, signing takes the signer straight to the new invoice; flag off, it does not', async () => {
  const t = await tenant('paynow');
  const prod = Number((await q('INSERT INTO crm_products (workspace_id, project_id, name, unit, price_cents, taxable, description, scope_text) VALUES (?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, 'Roof deposit', 'each', 250000, 0, '', ''])).insertId);
  const run = async () => {
    const { k } = await prepared(t);
    await items.saveItems(t.owner.scope, { contract_id: k.id, items: [{ product_id: prod, quantity: '1' }] });
    const r = await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' });
    return { k, token: tokenOf(r.json().result.link) };
  };
  const a = await run();
  const offSign = await sign(a.token, 'Ann Homeowner');
  assert.equal(offSign.statusCode, 200, offSign.body);
  assert.equal(offSign.json().pay_path, undefined, 'flag off: no pay link');
  setFlags(true);
  const b = await run();
  const onSign = await sign(b.token, 'Ann Homeowner');
  assert.equal(onSign.statusCode, 200, onSign.body);
  assert.match(onSign.json().pay_path, /^\/d\/[a-f0-9]{32}$/);
  const inv = await createBrowser(app).get(onSign.json().pay_path, { accept: 'application/json' });
  assert.equal(inv.statusCode, 200);
  assert.equal(inv.json().kind, 'invoice');
  assert.equal(inv.json().total_cents, 250000);
  // the HTML form answer goes to the invoice
  const c = await run();
  const form = await createBrowser(app).request({ method: 'POST', url: `/ct/${c.token}`, payload: `typed_name=Ann+Homeowner&agree=1`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.statusCode, 303, form.body.slice(0, 300));
  assert.match(form.headers.location, /^\/d\/[a-f0-9]{32}$/);
});

// ---------- review fixes (PR 496) ----------
test('review: files on a contract are frozen once a signer signed or a signer link is open', async () => {
  setFlags(true);
  const t = await tenant('files-lock');
  const { k } = await prepared(t);
  const cw = await import('../src/crm/contract-w63.js');
  await t.owner.must({ action: 'save-signers', contract_id: k.id, ...TWO });
  const attached = await cw.addFile(t.owner.scope, { contract_id: k.id, filename: 'scope.pdf', mimetype: 'application/pdf', content_base64: Buffer.from('%PDF-1.4 scope').toString('base64') }).catch((e) => e);
  assert.ok(attached.id, `no links yet, a file can be attached: ${attached.message}`);
  const made = await t.owner.must({ action: 'make-signer-links', contract_id: k.id });
  await assert.rejects(cw.removeFile(t.owner.scope, { file_id: attached.id, expect: 'contract' }), (e) => e.statusCode === 409, 'open signer link: files stay');
  await assert.rejects(cw.addFile(t.owner.scope, { contract_id: k.id, filename: 'b.pdf', mimetype: 'application/pdf', content_base64: Buffer.from('%PDF-1.4 b').toString('base64') }), (e) => e.statusCode === 409);
  await sign(tokenOf(made.links[0].link), 'Ann Homeowner');
  await t.owner.must({ action: 'revoke-links', contract_id: k.id });
  await assert.rejects(cw.removeFile(t.owner.scope, { file_id: attached.id, expect: 'contract' }), (e) => e.statusCode === 409, 'one signer signed: files stay even with the links off');
});

test('review: pay-now does not send a signer who is not the customer to the invoice', async () => {
  setFlags(true);
  const t = await tenant('paynow-signers');
  const prod = Number((await q('INSERT INTO crm_products (workspace_id, project_id, name, unit, price_cents, taxable, description, scope_text) VALUES (?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, 'Roof deposit', 'each', 250000, 0, '', ''])).insertId);
  const { k } = await prepared(t);
  await items.saveItems(t.owner.scope, { contract_id: k.id, items: [{ product_id: prod, quantity: '1' }] });
  await t.owner.must({ action: 'save-signers', contract_id: k.id, ...TWO });
  const made = await t.owner.must({ action: 'make-signer-links', contract_id: k.id });
  await sign(tokenOf(made.links[0].link), 'Ann Homeowner');
  const last = await sign(tokenOf(made.links[1].link), 'Bob Coowner');
  assert.equal(last.statusCode, 200, last.body);
  assert.equal(last.json().contract_status, 'signed');
  assert.equal(last.json().pay_path, undefined, 'the last signer is not handed the customer\'s payment page');
});

test('review: turning the multi-signer flag off keeps a contract that has signers workable', async () => {
  setFlags(true);
  const t = await tenant('flag-off-later');
  const { k } = await prepared(t);
  await t.owner.must({ action: 'save-signers', contract_id: k.id, ...TWO });
  config.crm.docMultiSigner = false;
  const page = await t.owner.read(`&contract=${k.id}`);
  assert.equal(page.extra.w64d.signers.length, 2, 'the Signers section stays for a contract that has signers');
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 409);
  await t.owner.must({ action: 'save-signers', contract_id: k.id }); // back to one signer
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 200);
  const other = (await prepared(t)).k; // no signer rows: still 404 with the flag off
  assert.equal((await t.owner.act({ action: 'save-signers', contract_id: other.id, ...TWO })).statusCode, 404);
});

test('review: the one-signer link already out blocks adding signers, and the page hides Send and Sign on this device', async () => {
  setFlags(true);
  const t = await tenant('stale-link');
  const { k } = await prepared(t);
  await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' });
  assert.equal((await t.owner.act({ action: 'save-signers', contract_id: k.id, ...TWO })).statusCode, 409, 'a one-signer link is open');
  await t.owner.must({ action: 'revoke-links', contract_id: k.id });
  await t.owner.must({ action: 'save-signers', contract_id: k.id, ...TWO });
  const html = await t.owner.b.get(`/crm/contracts?project=${t.projectId}&contract=${k.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /data-several-signers/);
  assert.doesNotMatch(html.body, /data-send-form/);
  assert.doesNotMatch(html.body, /data-device-type-form/);
});
