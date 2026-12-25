// test/crm.docs-w64.db.test.js - GHL parity W6.4 documents and contracts, database. Run alone:
// TEST_DATABASE_URL=.../rankhub_test_w64 node --test test/crm.docs-w64.db.test.js
// Nothing is sent to anyone: a decline alerts the team inside the app only, and every name and address is an example.com fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const cw = await import('../src/crm/contract-w63.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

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
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CPS Kentucky', `${tag}.example`]);
  const user = async (role, perms = null) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${tag}-${crypto.randomBytes(3).toString('hex')}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
    if (perms) { const ro = await team.createRole({ workspaceId, projectId: p.insertId, userId }, { name: `R ${r.insertId}`, permissions: perms }); await team.setUserRole({ workspaceId, projectId: p.insertId, userId }, { user_id: r.insertId, role_id: ro.id }); }
    return client(r.insertId, workspaceId, p.insertId);
  };
  return { workspaceId, projectId: p.insertId, owner: client(userId, workspaceId, p.insertId), user, scope: { workspaceId, projectId: p.insertId, userId } };
}
const contact = async (t, name = 'Paula Manager', extra = {}) => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, name, extra.email === undefined ? 'paula@example.com' : extra.email, extra.phone === undefined ? '8595550101' : extra.phone])).insertId);
const tokenOf = (link) => link.split('/ct/')[1];
const get = (path) => app.inject({ method: 'GET', url: path });
// the signer is anonymous: a browser that first loads the page gets the CSRF cookie, exactly as a real signer does
const anon = () => createBrowser(app);
const post = (path, payload) => anon().request({ method: 'POST', url: path, payload, headers: { accept: 'application/json', 'user-agent': 'SignerBrowser/1.0' } });
async function prepared(t, { body = 'Agreement for {{contact.name}}.', title = 'Service agreement', c = null } = {}) {
  const tpl = await t.owner.must({ action: 'save-template', name: title, body });
  const cid = c ?? await contact(t);
  const k = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: cid });
  return { tpl, k, cid };
}
async function sentLink(t, k) { return tokenOf((await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' })).link); }
const pl = (e) => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload);

// ---------- D-A1-136: the signer declines on the link ----------
test('D-A1-136: the signer declines with a reason from the list; the contract cannot be signed after, the team is told, the history and the workflow event are kept', async () => {
  const t = await tenant('dl');
  await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}','documents_contracts')", [t.workspaceId, t.projectId, 'Declined follow-up']);
  const { k } = await prepared(t, { body: 'Secret declined terms' });
  const token = await sentLink(t, k);
  const page = await get(`/ct/${token}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /data-decline-form/); assert.match(page.body, /name="reason" value="price"/);
  assert.equal((await post(`/ct/${token}/decline`, { reason: 'because I said so' })).statusCode, 400, 'a reason from the list');
  assert.equal((await post(`/ct/${token}/decline`, {})).statusCode, 400, 'a reason is required');
  assert.equal((await one('SELECT declined_at FROM crm_contracts WHERE id=?', [k.id])).declined_at, null, 'refused answers change nothing');
  const done = await post(`/ct/${token}/decline`, { reason: 'price' });
  assert.equal(done.statusCode, 200, done.body); assert.equal(done.json().declined, true);
  const row = await one('SELECT status, declined_at, decline_reason FROM crm_contracts WHERE id=?', [k.id]);
  assert.equal(row.status, 'draft'); assert.ok(row.declined_at); assert.equal(row.decline_reason, 'price');
  const after = await get(`/ct/${token}`);
  assert.equal(after.statusCode, 410); assert.match(after.body, /You declined this contract/); assert.doesNotMatch(after.body, /Secret declined terms/, 'the text is not shown once declined');
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1' })).statusCode, 409, 'a declined contract cannot be signed');
  assert.equal((await post(`/ct/${token}/decline`, { reason: 'other' })).statusCode, 409, 'declined once');
  assert.equal((await get(`/ct/${token}/contract.pdf`)).statusCode, 410);
  assert.equal((await one('SELECT status FROM crm_contracts WHERE id=?', [k.id])).status, 'draft', 'nothing was signed');
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='contract.declined' AND entity_id=? AND detail LIKE '%declined: The price%'", [k.id]), 'the history keeps the decline');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND title='Declined: Service agreement'", [t.workspaceId])).n), 1, 'the team is told once');
  const ev = await one("SELECT payload FROM crm_workflow_events WHERE event_type='documents_contracts' AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1", [t.workspaceId, t.projectId]);
  assert.ok(ev, 'a workflow event was written');
  assert.equal(pl(ev).status, 'declined'); assert.equal(pl(ev).document_id, Number(k.id)); assert.equal(pl(ev).reason, 'price');
});
test('D-A1-136: a signed contract cannot be declined, and the JSON answer names the error', async () => {
  const t = await tenant('ds');
  const { k } = await prepared(t);
  const token = await sentLink(t, k);
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1' })).statusCode, 200);
  const r = await post(`/ct/${token}/decline`, { reason: 'terms' });
  assert.equal(r.statusCode, 409); assert.match(r.json().error, /already signed/);
  assert.equal((await one('SELECT declined_at, status FROM crm_contracts WHERE id=?', [k.id])).status, 'signed');
  assert.equal((await one('SELECT declined_at FROM crm_contracts WHERE id=?', [k.id])).declined_at, null);
});

// ---------- D-A1-147: where the signer goes after signing ----------
test('D-A1-147: after signing from the link the signer goes to the sender\'s address; a bad address is refused; blank keeps the signed page', async () => {
  const t = await tenant('rd');
  assert.equal((await t.owner.act({ action: 'save-doc-settings', redirect_url: 'javascript:alert(1)' })).statusCode, 400, 'a script address is refused');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_doc_settings WHERE project_id=?', [t.projectId])).n), 0, 'a refused save changes nothing');
  await t.owner.must({ action: 'save-doc-settings', redirect_url: 'https://example.com/thank-you' });
  assert.equal((await cw.getSettings(t.scope)).redirect_url, 'https://example.com/thank-you');
  assert.equal((await t.owner.read('&tab=settings')).extra.w63.settings.redirect_url, 'https://example.com/thank-you', 'the settings page shows it');
  const { k, cid } = await prepared(t);
  const token = await sentLink(t, k);
  const json = await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1' });
  assert.equal(json.statusCode, 200, json.body); assert.equal(json.json().signed, true); assert.equal(json.json().redirect_url, 'https://example.com/thank-you');
  const second = await prepared(t, { title: 'Second agreement', c: cid });
  const token2 = await sentLink(t, second.k);
  const form = await anon().request({ method: 'POST', url: `/ct/${token2}`, payload: 'typed_name=Paula+Manager&agree=1', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', 'user-agent': 'SignerBrowser/1.0' } });
  assert.equal(form.statusCode, 303, form.body.slice(0, 200)); assert.equal(form.headers.location, 'https://example.com/thank-you');
  await t.owner.must({ action: 'save-doc-settings', redirect_url: '' });
  assert.equal((await cw.getSettings(t.scope)).redirect_url, '');
  const third = await prepared(t, { title: 'Third agreement', c: cid });
  const token3 = await sentLink(t, third.k);
  const page = await anon().request({ method: 'POST', url: `/ct/${token3}`, payload: 'typed_name=Paula+Manager&agree=1', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html', 'user-agent': 'SignerBrowser/1.0' } });
  assert.equal(page.statusCode, 200); assert.match(page.body, /Thank you, it is signed/); assert.equal(page.headers.location, undefined);
});

// ---------- tenant isolation ----------
test('W6.4: a decline and a redirect stay in their own workspace and project', async () => {
  const a = await tenant('isa'); const b = await tenant('isb');
  await a.owner.must({ action: 'save-doc-settings', redirect_url: 'https://example.com/a' });
  assert.equal((await cw.getSettings(b.scope)).redirect_url, '', 'another workspace has its own');
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other project', 'other.example']);
  assert.equal((await cw.getSettings({ workspaceId: a.workspaceId, projectId: p2.insertId, userId: null })).redirect_url, '', 'another project of the same workspace has its own');
  const ka = await prepared(a, { body: 'A terms' });
  const kb = await prepared(b, { body: 'B terms' });
  const ta = await sentLink(a, ka.k);
  const tb = await sentLink(b, kb.k);
  assert.equal((await post(`/ct/${ta}/decline`, { reason: 'scope' })).statusCode, 200);
  assert.equal((await one('SELECT declined_at FROM crm_contracts WHERE id=?', [kb.k.id])).declined_at, null, 'the other tenant contract is still open');
  const bPage = await get(`/ct/${tb}`);
  assert.equal(bPage.statusCode, 200); assert.match(bPage.body, /B terms/); assert.doesNotMatch(bPage.body, /A terms/);
  assert.equal((await post(`/ct/${tb}`, { typed_name: 'Paula Manager', agree: '1' })).statusCode, 200, 'the other tenant still signs');
  assert.notEqual((await one('SELECT declined_at FROM crm_contracts WHERE id=?', [ka.k.id])).declined_at, null);
});
