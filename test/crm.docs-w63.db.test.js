// test/crm.docs-w63.db.test.js - GHL parity W6.3 documents and contracts, database. Run alone:
// TEST_DATABASE_URL=.../rankhub_test_w63 node --test test/crm.docs-w63.db.test.js
// Nothing is sent to anyone: outbound email is off unless a test turns it on (and then the message only queues; there is no SMTP here), texting
// is off, and every name and address is an example.com fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const contracts = await import('../src/crm/contracts.js');
const cw = await import('../src/crm/contract-w63.js');
const pay = await import('../src/crm/payments.js');
const itemsW61 = await import('../src/crm/pay-contract-w61.js');
const docEmail = await import('../src/crm/doc-email.js');
const team = await import('../src/field/team.js');
const { hashToken } = await import('../src/util/token-hash.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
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
async function prepared(t, { body = 'Agreement for {{contact.name}}.', sign_modes = '', c = null, title = 'Service agreement' } = {}) {
  const tpl = await t.owner.must({ action: 'save-template', name: title, body, sign_modes });
  const cid = c ?? await contact(t);
  const k = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: cid });
  return { tpl, k, cid };
}

// ---------- GHL-197 / D-A1-137 / D-A1-141: send, the signer's page, draw or type ----------
test('send as a link: shown once, only its hash is stored, the signer signs by typing, the certificate says so', async () => {
  const t = await tenant('lk');
  const { k } = await prepared(t, { sign_modes: 'type' });
  const sent = await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' });
  assert.match(sent.link, /\/ct\/[a-f0-9]{32}$/);
  const token = tokenOf(sent.link);
  const row = await one('SELECT * FROM crm_contract_links WHERE contract_id=?', [k.id]);
  assert.equal(row.token_hash, hashToken(token)); assert.equal(row.token_hint, token.slice(-6));
  assert.ok(!JSON.stringify(row).includes(token), 'the token itself is not stored');
  assert.ok(!JSON.stringify(await t.owner.read(`&contract=${k.id}`)).includes(token), 'the staff page never lists a working link');
  const page = await get(`/ct/${token}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Agreement for Paula Manager\./);
  assert.match(page.body, /data-type-form/); assert.doesNotMatch(page.body, /data-sign-pad/, 'a typed-only contract shows no drawing pad');
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1', png: PNG_1PX })).statusCode, 400, 'drawing is turned off');
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager' })).statusCode, 400, 'I agree is required');
  const done = await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1', signer_email: 'paula@example.com' });
  assert.equal(done.statusCode, 200, done.body); assert.equal(done.json().signed, true);
  const after = await one('SELECT * FROM crm_contracts WHERE id=?', [k.id]);
  assert.equal(after.status, 'signed'); assert.equal(after.sign_method, 'type_link'); assert.equal(after.signature_png, null);
  assert.equal(after.signer_ip_hash, contracts.ipHash('127.0.0.1')); assert.ok(!JSON.stringify(after).includes('127.0.0.1'));
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1' })).statusCode, 409, 'signed once');
  assert.equal((await get(`/ct/${token}/certificate.pdf`)).statusCode, 200);
  const cert = (await t.owner.read(`&contract=${k.id}`)).extra.cert;
  assert.equal(cert.sign_method, 'type_link');
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='contract.signed' AND entity_id=? AND detail LIKE '%signing link%'", [k.id]));
});
test('draw and type both allowed: a drawing signs, the page shows the pad and the typed form', async () => {
  const t = await tenant('dr');
  const { k } = await prepared(t);
  const token = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' })).link);
  const page = await get(`/ct/${token}`);
  assert.match(page.body, /data-sign-pad/); assert.match(page.body, /data-type-form/);
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1', png: 'data:image/png;base64,bm90IGEgcG5n' })).statusCode, 400, 'not a real picture');
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1', png: PNG_1PX })).statusCode, 200);
  assert.equal((await one('SELECT sign_method, signature_png FROM crm_contracts WHERE id=?', [k.id])).sign_method, 'draw_link');
});
test('a draw-only contract refuses a typed signature; the project default applies when the template has none', async () => {
  const t = await tenant('dd');
  await t.owner.must({ action: 'save-doc-settings', sign_modes: 'draw', expiry_days: '5' });
  const { k } = await prepared(t);
  assert.equal((await one('SELECT sign_modes FROM crm_contracts WHERE id=?', [k.id])).sign_modes, 'draw', 'the project default is copied onto the contract');
  const token = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' })).link);
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1' })).statusCode, 400);
  assert.doesNotMatch((await get(`/ct/${token}`)).body, /data-type-form/);
  const days = Number((await one('SELECT DATEDIFF(expires_at, NOW()) AS d FROM crm_contracts WHERE id=?', [k.id])).d);
  assert.ok(days >= 4 && days <= 5, `the project's 5 days applied, got ${days}`);
});

// ---------- the link's security ----------
test('an unknown, malformed, turned-off or expired link shows one plain page; a signer sees only their own contract', async () => {
  const t = await tenant('sec');
  const a = await prepared(t, { body: 'Secret terms A', title: 'Contract A' });
  const b = await prepared(t, { body: 'Secret terms B', title: 'Contract B', c: await contact(t, 'Other Person', { email: 'other@example.com' }) });
  const ta = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: a.k.id, channel: 'link' })).link);
  const tb = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: b.k.id, channel: 'link' })).link);
  const pa = await get(`/ct/${ta}`);
  assert.match(pa.body, /Secret terms A/); assert.doesNotMatch(pa.body, /Secret terms B|Other Person/);
  assert.doesNotMatch((await get(`/ct/${tb}`)).body, /Secret terms A/);
  assert.equal((await get('/ct/' + 'f'.repeat(32))).statusCode, 404, 'a well-formed token nobody holds');
  for (const bad of ['/ct/' + 'f'.repeat(31), '/ct/' + ta.toUpperCase(), `/ct/${ta}x`]) { // not a public path at all: the login wall answers, never the contract
    const r = await get(bad); assert.notEqual(r.statusCode, 200, bad); assert.doesNotMatch(r.body, /Secret terms|Contract A/);
  }
  assert.equal((await post(`/ct/${'f'.repeat(32)}`, { typed_name: 'Nobody', agree: '1' })).statusCode, 404);
  // expired: the link's own date, checked on the page and again when signing
  await q('UPDATE crm_contract_links SET expires_at=DATE_SUB(NOW(3), INTERVAL 1 MINUTE) WHERE contract_id=?', [a.k.id]);
  const ex = await get(`/ct/${ta}`); assert.equal(ex.statusCode, 410); assert.doesNotMatch(ex.body, /Secret terms A|Contract A/);
  assert.equal((await post(`/ct/${ta}`, { typed_name: 'Paula Manager', agree: '1' })).statusCode, 410);
  assert.equal((await get(`/ct/${ta}/contract.pdf`)).statusCode, 410);
  assert.equal((await one('SELECT status FROM crm_contracts WHERE id=?', [a.k.id])).status, 'draft', 'nothing was signed');
  // turned off
  assert.equal((await t.owner.must({ action: 'revoke-links', contract_id: b.k.id })).revoked, 1);
  assert.equal((await get(`/ct/${tb}`)).statusCode, 410);
  assert.equal((await post(`/ct/${tb}`, { typed_name: 'Other Person', agree: '1' })).statusCode, 410);
  // a new send makes a fresh link; the old one stays off
  const tb2 = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: b.k.id, channel: 'link' })).link);
  assert.notEqual(tb2, tb); assert.equal((await get(`/ct/${tb2}`)).statusCode, 200); assert.equal((await get(`/ct/${tb}`)).statusCode, 410);
  // a voided contract's link is closed
  await t.owner.must({ action: 'void', contract_id: b.k.id });
  assert.equal((await get(`/ct/${tb2}`)).statusCode, 410);
});
test('contract text with markup prints as text on the signer page', async () => {
  const t = await tenant('xss');
  const { k } = await prepared(t, { body: 'Pay <script>alert(1)</script> and <img src=x onerror=alert(2)> now.' });
  const token = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' })).link);
  const html = (await get(`/ct/${token}`)).body;
  assert.ok(!html.includes('<script>alert(1)</script>') && !html.includes('<img src=x'), 'escaped');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
});
test('send is for documents.edit; another workspace and another project of the same workspace see nothing', async () => {
  const t = await tenant('iso');
  const { k } = await prepared(t);
  const viewer = await t.user('viewer');
  assert.equal((await viewer.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 403);
  assert.equal((await viewer.act({ action: 'revoke-links', contract_id: k.id })).statusCode, 403);
  const member = await t.user('member');
  assert.equal((await member.act({ action: 'save-doc-settings', sign_modes: 'type' })).statusCode, 403, 'settings are owner or admin');
  assert.equal((await member.act({ action: 'save-block', name: 'x', body: 'y' })).statusCode, 403, 'the library is owner or admin');
  assert.equal((await member.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 403, 'a send is a publish: owner or admin, as for every other send');
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 200);
  const other = await tenant('ot');
  assert.equal((await other.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 404);
  assert.equal((await other.owner.act({ action: 'revoke-links', contract_id: k.id })).statusCode, 404);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', 'second.example']);
  const sameWs = client(t.owner.userId, t.workspaceId, p2.insertId);
  assert.equal((await sameWs.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 404, 'a contract of another project');
  assert.deepEqual((await sameWs.read(`&contract=${k.id}`)).extra.w63.links, []);
});

// ---------- the delivery gates ----------
test('email: refused while Outbound email is off; on, it queues the signer wording with their own link; an opt-out is respected', async () => {
  const t = await tenant('em');
  const { k, cid } = await prepared(t);
  const off = await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'email' });
  assert.equal(off.statusCode, 409); assert.match(off.json().error || off.body, /Outbound email is off/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE project_id=?', [t.projectId])).n), 0, 'nothing written');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contract_links WHERE contract_id=?', [k.id])).n), 0, 'no link made by a refused send');
  await docEmail.setOutboundEmail(t.scope, true);
  await t.owner.must({ action: 'save-doc-settings', email_subject: 'Sign {title} please', email_body: 'Hi {first_name}, open {link}', expiry_days: '10' });
  const sent = await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'email' });
  assert.equal(sent.to, 'paula@example.com'); assert.equal(sent.link, undefined, 'the link rides in the message, not the answer');
  const m = await one("SELECT * FROM crm_messages WHERE project_id=? AND channel='email'", [t.projectId]);
  assert.equal(m.subject, 'Sign Service agreement please'); assert.match(m.body, /^Hi Paula, open http.*\/ct\/[a-f0-9]{32}$/);
  assert.notEqual(m.status, 'sent', 'no mail server in tests');
  const token = tokenOf(m.body.split(' ').pop());
  assert.equal((await get(`/ct/${token}`)).statusCode, 200);
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'email' })).statusCode, 200, 'a resend makes another link');
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,?,?,?,?,?,?,?)", [cid, 'email', t.workspaceId, t.projectId, 'paula@example.com', 'revoked', 1, 'test']);
  const out = await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'email' });
  assert.equal(out.statusCode, 409); assert.match(out.body, /opted out/);
});
test('text: refused while texting is off, and a contact with no phone or email is refused with the reason', async () => {
  const t = await tenant('sm');
  const { k } = await prepared(t);
  const r = await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'sms' });
  assert.equal(r.statusCode, 409); assert.match(r.body, /Texting is not configured/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE project_id=?', [t.projectId])).n), 0);
  const none = await prepared(t, { c: await contact(t, 'No Contact', { email: '', phone: '' }), title: 'No contact' });
  await docEmail.setOutboundEmail(t.scope, true);
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: none.k.id, channel: 'email' })).statusCode, 400);
  const nobody = await t.owner.must({ action: 'create-contract', template_id: none.tpl.id });
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: nobody.id, channel: 'email' })).statusCode, 400, 'no contact at all');
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: nobody.id, channel: 'link' })).statusCode, 200, 'a link needs no contact');
});
test('a signed or voided contract is not sent again', async () => {
  const t = await tenant('ns');
  const { k } = await prepared(t);
  await t.owner.must({ action: 'sign', contract_id: k.id, typed_name: 'Paula Manager', agree: '1', png: PNG_1PX });
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'link' })).statusCode, 409);
});

// ---------- GHL-198 / D-A1-138: defaults, alerts, expiry warning ----------
test('settings are checked and kept per project; alerts go to the people chosen and obey the switches', async () => {
  const t = await tenant('st');
  for (const bad of [{ sign_modes: 'upload' }, { expiry_days: '0' }, { expiry_days: '91' }, { expiry_warn_days: '15' }, { alert_user_ids: '999999' }]) assert.equal((await t.owner.act({ action: 'save-doc-settings', ...bad })).statusCode, 400, JSON.stringify(bad));
  const member = await t.user('member', ['jobs.view', 'documents.view', 'documents.edit']);
  await t.owner.must({ action: 'save-doc-settings', sign_modes: 'draw,type', expiry_days: '7', expiry_warn_days: '1', notify_received: '1', notify_signed: '1', alert_user_ids: String(member.userId) });
  const { k } = await prepared(t);
  const token = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' })).link);
  await get(`/ct/${token}`);
  await get(`/ct/${token}`);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND user_id=? AND title LIKE 'Opened by the signer:%'", [t.workspaceId, member.userId])).n), 1, 'the first open only');
  assert.equal(Number((await one('SELECT view_count AS n FROM crm_contract_links WHERE contract_id=?', [k.id])).n), 2);
  await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND user_id=? AND title LIKE 'Signed:%'", [t.workspaceId, member.userId])).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND user_id=? AND title LIKE 'Signed:%'", [t.workspaceId, t.owner.userId])).n), 0, 'only the people chosen');
  await t.owner.must({ action: 'save-doc-settings', notify_signed: '', notify_received: '', alert_user_ids: '' });
  const s = await cw.getSettings(t.scope);
  assert.equal(Number(s.notify_signed), 0); assert.equal(Number(s.expiry_days), 14, 'a save without a value goes back to the default');
  const other = await tenant('st2');
  assert.equal(Number((await cw.getSettings(other.scope)).expiry_days), 14, 'another project has its own');
});
test('the expiry warning goes once, to the team always and to the signer only while email is on', async () => {
  const t = await tenant('wn');
  await t.owner.must({ action: 'save-doc-settings', expiry_days: '2', expiry_warn_days: '3' });
  const { k } = await prepared(t);
  assert.equal(await cw.sweepContractExpiry(), 0, 'never sent: nothing to warn about');
  await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' });
  assert.equal(await cw.sweepContractExpiry(), 1);
  assert.equal(await cw.sweepContractExpiry(), 0, 'once');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND title LIKE 'Signing link expires soon:%'", [t.workspaceId])).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE project_id=?', [t.projectId])).n), 0, 'email is off, so the signer is not written to');
  await docEmail.setOutboundEmail(t.scope, true);
  await q('UPDATE crm_contracts SET expiry_warned_at=NULL WHERE id=?', [k.id]);
  assert.equal(await cw.sweepContractExpiry(), 1);
  const m = await one("SELECT * FROM crm_messages WHERE project_id=? AND channel='email'", [t.projectId]);
  assert.match(m.subject, /^Reminder: Service agreement expires /);
  await t.owner.must({ action: 'save-doc-settings', expiry_days: '2', expiry_warn_days: '0' });
  await q('UPDATE crm_contracts SET expiry_warned_at=NULL WHERE id=?', [k.id]);
  assert.equal(await cw.sweepContractExpiry(), 0, 'a warning of 0 days is off');
});

// ---------- GHL-199: the invoice made when the contract is signed from the link ----------
test('signing from the link makes and issues the invoice for the contract products', async () => {
  const t = await tenant('inv');
  const p = await pay.saveProduct(t.scope, { name: 'Roof inspection', price: '150.00', unit: 'each', taxable: '0' });
  const { tpl, k } = await prepared(t);
  await itemsW61.saveItems(t.scope, { contract_id: k.id, items: JSON.stringify([{ product_id: p.id, quantity: '2' }]) });
  const token = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' })).link);
  assert.equal((await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1' })).statusCode, 200);
  const after = await one('SELECT invoice_id FROM crm_contracts WHERE id=?', [k.id]);
  assert.ok(after.invoice_id, 'an invoice was made');
  const inv = await one('SELECT * FROM crm_documents WHERE id=? AND workspace_id=?', [after.invoice_id, t.workspaceId]);
  assert.equal(inv.status, 'issued'); assert.equal(Number(inv.total_cents), 30000);
  void tpl;
});

// ---------- D-A1-139: files ----------
test('files: type and size are checked, a template file travels to each contract, the signer downloads only their contract\'s files', async () => {
  const t = await tenant('fl');
  const tpl = await t.owner.must({ action: 'save-template', name: 'With file', body: 'Body.' });
  const up = (extra) => t.owner.b.post(`/crm/contract-files?project=${t.projectId}`, { filename: 'scope.pdf', mimetype: 'application/pdf', content_base64: PDF.toString('base64'), ...extra });
  assert.equal((await up({ template_id: tpl.id, filename: 'page.html', mimetype: 'text/html', content_base64: Buffer.from('<script>1</script>').toString('base64') })).statusCode, 400, 'html is refused');
  assert.equal((await up({ template_id: tpl.id, filename: 'fake.pdf', content_base64: Buffer.from('not a pdf at all').toString('base64') })).statusCode, 400, 'the bytes must match the type');
  assert.equal((await up({ template_id: tpl.id, content_base64: '' })).statusCode, 400, 'empty');
  assert.equal((await up({})).statusCode, 400, 'a template or a contract is required');
  const member = await t.user('member');
  assert.equal((await member.b.post(`/crm/contract-files?project=${t.projectId}`, { template_id: tpl.id, filename: 'scope.pdf', mimetype: 'application/pdf', content_base64: PDF.toString('base64') })).statusCode, 403, 'template files are owner or admin');
  const tf = (await up({ template_id: tpl.id })).json();
  assert.equal(tf.owner_kind, 'template');
  const c = await contact(t);
  const k = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: c });
  const kf = await cw.listFiles(t.scope, 'contract', k.id);
  assert.equal(kf.length, 1); assert.equal(kf[0].filename, 'scope.pdf');
  const k2 = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: c });
  const token = tokenOf((await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' })).link);
  const page = await get(`/ct/${token}`);
  assert.match(page.body, new RegExp(`/ct/${token}/file/${kf[0].id}`));
  const dl = await get(`/ct/${token}/file/${kf[0].id}`);
  assert.equal(dl.statusCode, 200); assert.match(dl.headers['content-disposition'], /^attachment/); assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  assert.ok(dl.rawPayload.equals(PDF));
  const kf2 = await cw.listFiles(t.scope, 'contract', k2.id);
  assert.equal((await get(`/ct/${token}/file/${kf2[0].id}`)).statusCode, 404, "another contract's file is not reachable with this link");
  assert.equal((await get(`/ct/${token}/file/${tf.id}`)).statusCode, 404, "the template's own row is not a contract file");
  // staff download: workspace and project checked
  assert.equal((await t.owner.b.get(`/crm/contract-files/${kf[0].id}?project=${t.projectId}`)).statusCode, 200);
  const other = await tenant('fl2');
  assert.equal((await other.owner.b.get(`/crm/contract-files/${kf[0].id}?project=${other.projectId}`)).statusCode, 404);
  // a contract can take files while it is open, and not after it is signed
  assert.equal((await up({ contract_id: k.id, filename: 'extra.pdf' })).statusCode, 200);
  await post(`/ct/${token}`, { typed_name: 'Paula Manager', agree: '1' });
  assert.equal((await up({ contract_id: k.id, filename: 'late.pdf' })).statusCode, 409);
  assert.equal((await t.owner.act({ action: 'remove-contract-file', file_id: kf[0].id })).statusCode, 409, 'a signed contract keeps the files it was sent with');
  const cnt = async (kind, id) => Number((await one('SELECT COUNT(*) AS n FROM crm_contract_files WHERE owner_kind=? AND owner_id=?', [kind, id])).n);
  // the five-file limit and the template/contract split on removal
  for (let i = 0; i < 4; i++) assert.equal((await up({ template_id: tpl.id, filename: `f${i}.pdf` })).statusCode, 200);
  assert.equal((await up({ template_id: tpl.id, filename: 'sixth.pdf' })).statusCode, 409);
  assert.equal(await cnt('template', tpl.id), 5);
  assert.equal((await member.act({ action: 'remove-template-file', file_id: tf.id })).statusCode, 403);
  assert.equal((await t.owner.act({ action: 'remove-contract-file', file_id: tf.id })).statusCode, 404, 'a template file cannot be removed as a contract file');
  assert.equal((await t.owner.act({ action: 'remove-template-file', file_id: tf.id, template_id: tpl.id })).statusCode, 200);
});

// ---------- D-A1-142 / D-A1-143: library and tokens ----------
test('library blocks fill a template; a missing or nested block is refused; archived blocks are not used', async () => {
  const t = await tenant('lb');
  await t.owner.must({ action: 'save-block', name: 'Payment terms', body: 'Net 30 days. {{contact.name}} agrees.' });
  const tpl = await t.owner.must({ action: 'save-template', name: 'Uses blocks', body: 'Hello.\n{{block:Payment terms}}\nEnd.' });
  assert.equal((await t.owner.act({ action: 'save-template', name: 'Bad', body: '{{block:Nope}}' })).statusCode, 400, 'a block not in the library is refused when the template is saved');
  assert.equal((await t.owner.act({ action: 'save-block', name: 'Nested', body: 'x {{block:Payment terms}}' })).statusCode, 400);
  assert.equal((await t.owner.act({ action: 'save-block', name: 'Payment terms', body: 'dup' })).statusCode, 409, 'names are unique');
  const c = await contact(t, 'Paula Manager');
  const k = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: c });
  assert.equal((await one('SELECT body FROM crm_contracts WHERE id=?', [k.id])).body, 'Hello.\nNet 30 days. Paula Manager agrees.\nEnd.');
  const blk = await one('SELECT id FROM crm_content_blocks WHERE project_id=?', [t.projectId]);
  await t.owner.must({ action: 'save-block', block_id: blk.id, name: 'Payment terms', body: 'Net 30 days.', archived: '1' });
  assert.equal((await t.owner.act({ action: 'create-contract', template_id: tpl.id, contact_id: c })).statusCode, 409, 'an archived block is not filled in');
  const other = await tenant('lb2');
  const otherTpl = await other.owner.act({ action: 'save-template', name: 'Steals', body: '{{block:Payment terms}}' });
  assert.equal(otherTpl.statusCode, 400, "another workspace's blocks are not visible");
});
test('deal tokens fill from the contact\'s deal; a deal of another contact is refused; values print as text', async () => {
  const t = await tenant('dl');
  const pipe = await q("INSERT INTO crm_pipelines (workspace_id, project_id, name, is_default) VALUES (?,?,?,1)", [t.workspaceId, t.projectId, 'Roof leads']);
  const stage = await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,?)", [t.workspaceId, pipe.insertId, 'Proposal sent', 0, 'open']);
  const c = await contact(t, 'Paula Manager');
  const c2 = await contact(t, 'Other Person', { email: 'o@example.com' });
  const deal = await q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, c, stage.insertId, 'Reroof {{custom.company_name}}', 1240000, 'open']);
  const tpl = await t.owner.must({ action: 'save-template', name: 'Deal terms', body: '{{deal.title}} / {{deal.value}} / {{deal.stage}} / {{deal.id}} / {{custom.company_name}}' });
  await q("INSERT INTO crm_custom_values (workspace_id, project_id, value_key, label, value_text) VALUES (?,?,'company_name','Company','CPS LLC')", [t.workspaceId, t.projectId]);
  const k = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: c });
  const body = (await one('SELECT body, opportunity_id FROM crm_contracts WHERE id=?', [k.id]));
  assert.equal(Number(body.opportunity_id), Number(deal.insertId), "the contact's one open deal is used");
  assert.equal(body.body, `Reroof { {custom.company_name} } / $12,400.00 / Proposal sent / ${deal.insertId} / CPS LLC`, 'the deal title is text, never evaluated as a token');
  assert.equal((await t.owner.act({ action: 'create-contract', template_id: tpl.id, contact_id: c2, opportunity_id: deal.insertId })).statusCode, 404, "a deal of another contact");
  const noDeal = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: c2 });
  assert.equal((await one('SELECT body FROM crm_contracts WHERE id=?', [noDeal.id])).body, ' /  /  /  / CPS LLC', 'no deal: the tokens are empty');
  const o = await tenant('dl2');
  const oc = await contact(o, 'Pat');
  const ot = await o.owner.must({ action: 'save-template', name: 'x', body: '{{deal.title}}' });
  assert.equal((await o.owner.act({ action: 'create-contract', template_id: ot.id, contact_id: oc, opportunity_id: deal.insertId })).statusCode, 404, "another workspace's deal");
});

// ---------- GHL-201: the API ----------
test('the API reads templates and contracts and sends through the same page, with the same gates', async () => {
  const t = await tenant('api');
  const { k } = await prepared(t);
  const v = await t.owner.read(`&tab=templates`);
  assert.ok(v.extra.templates.length === 1 && v.extra.w63.settings.expiry_days === 14);
  const one1 = await t.owner.read(`&contract=${k.id}`);
  assert.equal(one1.extra.selected.id, k.id); assert.deepEqual(one1.extra.w63.files, []);
  const r = await t.owner.must({ action: 'send-contract', contract_id: k.id, channel: 'link' });
  assert.ok(r.link && r.expires_on);
  assert.equal((await t.owner.read(`&contract=${k.id}`)).extra.w63.links.length, 1);
  assert.equal((await t.owner.act({ action: 'send-contract', contract_id: k.id, channel: 'fax' })).statusCode, 400);
});

// ---------- GHL-197: the workflow step ----------
test('the Send documents and contracts step drafts, and with a channel sends through the same gates; a closed gate leaves the draft and says why', async () => {
  const t = await tenant('wf');
  const { runPayStep } = await import('../src/crm/pay-workflow.js');
  const tpl = await t.owner.must({ action: 'save-template', name: 'Workflow agreement', body: 'Agreement for {{contact.name}}.' });
  const c = await contact(t);
  const db = { get: (sql, args) => one(sql, args) };
  const run = { workspace_id: t.workspaceId, project_id: t.projectId, id: 1, seq: 1 };
  const step = { type: 'send_documents_and_contracts' };
  const exec = (cfg, dry = false) => runPayStep(db, t.scope, run, step, cfg, { id: c, name: 'Paula Manager' }, { dry, next: 'n2' });
  assert.equal((await exec({ template_id: '999999' })).outcome, 'failed', 'a template of no workspace');
  assert.equal((await exec({ template_id: String(tpl.id), channel: 'fax' })).outcome, 'failed');
  assert.match((await exec({ template_id: String(tpl.id), channel: 'email' }, true)).detail, /Would draft .* send the signing link by email/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contracts WHERE project_id=?', [t.projectId])).n), 0, 'a dry run makes nothing');
  const plain = await exec({ template_id: String(tpl.id) });
  assert.equal(plain.outcome, 'ok'); assert.match(plain.detail, /Nothing was sent/);
  const blocked = await exec({ template_id: String(tpl.id), channel: 'email' });
  assert.equal(blocked.outcome, 'blocked'); assert.match(blocked.detail, /drafted.*Not sent: Outbound email is off/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE project_id=?', [t.projectId])).n), 0);
  await docEmail.setOutboundEmail(t.scope, true);
  const sent = await exec({ template_id: String(tpl.id), channel: 'email' });
  assert.equal(sent.outcome, 'ok'); assert.match(sent.detail, /sent by email to paula@example\.com/);
  const m = await one("SELECT * FROM crm_messages WHERE project_id=? AND channel='email'", [t.projectId]);
  assert.match(m.body, /\/ct\/[a-f0-9]{32}/);
  const text = await exec({ template_id: String(tpl.id), channel: 'sms' });
  assert.equal(text.outcome, 'blocked'); assert.match(text.detail, /Texting is not configured/);
});
