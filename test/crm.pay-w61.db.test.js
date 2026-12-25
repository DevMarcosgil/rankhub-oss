// test/crm.pay-w61.db.test.js - GHL parity W6.1 (invoices, estimates and payments), database. Run alone:
// TEST_DATABASE_URL=.../rankhub_test_w61 node --test test/crm.pay-w61.db.test.js. Names and figures are fixtures; nothing is sent or charged.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const team = await import('../src/field/team.js');
const inv = await import('../src/crm/pay-invoice-w61.js');

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
const PDF_B64 = PDF.toString('base64');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/payments?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url(), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; };
  const page = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  return { b, act, must, page, url, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId } };
}
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const t = client(userId, workspaceId, p.insertId);
  t.contact = await crm.createContactTx(t.scope, { name: 'Ivy Invoice', email: 'ivy@example.com', phone: '(859) 555-0142' });
  return t;
}
// A member of the owner's workspace, signed in, optionally with a Team role.
async function member(t, email, permissions = null) {
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, 'Morgan Member', hashPassword('longenough123'), 'member']);
  const userId = Number(r.insertId);
  if (permissions) { const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions }); await team.setUserRole(t.scope, { user_id: userId, role_id: role.id }); }
  return client(userId, t.workspaceId, t.projectId);
}
const draft = async (t, { kind = 'invoice', price = '100.00', qty = '2', tax = '6', contactId = t.contact.id } = {}) => {
  const d = await pay.createDocument(t.scope, { kind, contact_id: contactId, title: 'Reroof', tax_rate: tax, due_date: kind === 'invoice' ? '2026-12-31' : null });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Shingles', quantity: qty, unit_price: price, taxable: '1' });
  return d.id;
};
const issue = async (t, o) => { const id = await draft(t, o); await pay.finalize(t.scope, { document_id: id }); return id; };
const stageOf = async (t) => (await crm.readPipeline(t.scope)).stages[0].id;

// ---------- review fixes: authorization ----------
test('D-A6-021: an assigned-only login gets 404 for another person\'s deal and contact payments, and sees its own', async () => {
  const t = await tenant();
  const mate = await member(t, 'mate@example.com', ['jobs.view', 'money.view', 'money.edit', 'crm.assigned_only']);
  const theirs = await crm.createContactTx(t.scope, { name: 'Owned By Mate', email: 'mine@example.com', owner_id: mate.userId });
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [mate.userId, theirs.id]);
  const stage = await stageOf(t);
  const dealMine = await crm.createOpportunityTx(t.scope, { contact_id: theirs.id, stage_id: stage, title: 'Mine' });
  const dealOther = await crm.createOpportunityTx(t.scope, { contact_id: t.contact.id, stage_id: stage, title: 'Not mine' });
  await issue(t);
  const read = (m, qs) => m.b.get(m.url(`&action=payments-for&${qs}`));
  assert.equal((await read(mate, `contact_id=${t.contact.id}`)).statusCode, 404, 'another person\'s contact');
  assert.equal((await read(mate, `deal_id=${dealOther.id}`)).statusCode, 404, 'another person\'s deal');
  assert.equal((await read(mate, `contact_id=${theirs.id}`)).statusCode, 200, 'its own contact');
  assert.equal((await read(mate, `deal_id=${dealMine.id}`)).statusCode, 200, 'its own deal');
  assert.equal((await read(t, `contact_id=${t.contact.id}`)).statusCode, 200, 'the owner sees all');
  await assert.rejects(inv.paymentsFor(mate.scope, { dealId: dealOther.id }), { statusCode: 404 });
  await assert.rejects(inv.paymentsFor(mate.scope, { contactId: t.contact.id }), { statusCode: 404 });
});

test('D-A6-001: the generic field admin key does not lift an owner-only payments action; the exact pay.<area> key does', async () => {
  const t = await tenant();
  const adminKey = await member(t, 'adminkey@example.com', ['jobs.view', 'money.view', 'money.edit', 'admin']);
  const settingsKey = await member(t, 'settingskey@example.com', ['jobs.view', 'money.view', 'money.edit', 'pay.settings']);
  const otherKey = await member(t, 'otherkey@example.com', ['jobs.view', 'money.view', 'money.edit', 'pay.orders']);
  const save = (m) => m.act({ action: 'save-settings', business_name: 'Acme Roofing' });
  assert.equal((await save(adminKey)).statusCode, 403, 'the field admin key is not a payments grant');
  assert.equal((await save(otherKey)).statusCode, 403, 'a granular role without pay.settings');
  assert.equal((await save(settingsKey)).statusCode, 200, 'a granular role with pay.settings');
  assert.equal((await save(t)).statusCode, 200, 'the owner');
  assert.equal((await settingsKey.act({ action: 'void', document_id: await issue(t) })).statusCode, 403, 'void stays owner-only');
  for (const action of ['remove-pay-keys', 'set-pay-channel', 'save-pay-account']) assert.equal((await settingsKey.act({ action })).statusCode, 403, `${action}: processor keys stay owner or admin only`);
  const legacy = await member(t, 'legacy@example.com');
  assert.equal((await save(legacy)).statusCode, 403, 'a role with none of the six keys is unchanged');
  assert.equal((await otherKey.b.get(otherKey.url('&tab=settings'))).statusCode, 403, 'the part is hidden too');
  assert.equal((await otherKey.b.get(otherKey.url('&tab=orders'))).statusCode, 200);
});

// ---------- rows ----------
test('GHL-135: a tip is a non-taxable line, replaced when it changes, locked once issued', async () => {
  const t = await tenant(); const id = await draft(t);
  const a = await t.must({ action: 'set-tip', document_id: id, tip_percent: '10' });
  assert.deepEqual([a.tip_cents, a.total_cents], [2000, 23200]);
  assert.equal(Number((await pay.readDocument(t.scope, id)).tax_cents), 1200, 'no tax on the tip');
  assert.equal((await t.must({ action: 'set-tip', document_id: id, tip_amount: '5.50' })).total_cents, 21750);
  assert.equal((await pay.readDocument(t.scope, id)).lines.filter((l) => Number(l.is_tip)).length, 1);
  assert.equal((await t.must({ action: 'set-tip', document_id: id, clear: '1' })).total_cents, 21200);
  await pay.finalize(t.scope, { document_id: id });
  assert.equal((await t.act({ action: 'set-tip', document_id: id, tip_percent: '10' })).statusCode, 409);
});

test('GHL-135, GHL-143: send an invoice by email and text; confirm needed; drafts while sending is off', async () => {
  const t = await tenant(); const id = await issue(t);
  assert.equal((await t.act({ action: 'send-invoice', document_id: id, channel: 'both' })).statusCode, 409);
  const sent = await t.must({ action: 'send-invoice', document_id: id, channel: 'both', confirm: '1' });
  assert.deepEqual(sent.results.map((r) => [r.channel, r.status]), [['email', 'drafted'], ['sms', 'drafted']]);
  assert.deepEqual((await q('SELECT status FROM crm_messages WHERE workspace_id=? ORDER BY id', [t.workspaceId])).map((m) => m.status), ['blocked', 'blocked']);
});

test('GHL-143: a reminder is made once per invoice and rule, on its day', async () => {
  const t = await tenant();
  await t.must({ action: 'save-reminder-rule', kind: 'before', days: '3', channel: 'email', subject: 'Soon {invoice_number}', body: 'Due {due_date}: {link}' });
  const id = await issue(t);
  assert.equal(await inv.runReminders('2026-12-27'), 0);
  assert.equal(await inv.runReminders('2026-12-28'), 1);
  assert.equal(await inv.runReminders('2026-12-28'), 0, 'once');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_pay_reminder_log WHERE document_id=?', [id])).n), 1);
  const id2 = await issue(t); await t.must({ action: 'toggle-reminders', document_id: id2, reminders_off: '1' });
  assert.equal(await inv.runReminders('2026-12-29'), 0, 'reminders off');
});

test('GHL-142: files on an invoice: customer page and download use the link\'s own document; types, cap and isolation', async () => {
  const t = await tenant(); const id = await issue(t);
  const add = await t.must({ action: 'add-doc-file', document_id: id, filename: 'scope.pdf', content_base64: PDF_B64 });
  assert.equal((await pay.readDocument(t.scope, id)).attachments.length, 1);
  const dl = await t.b.get(`/crm/doc-files/${add.id}?project=${t.projectId}`);
  assert.equal(dl.statusCode, 200); assert.match(dl.headers['content-disposition'], /^attachment/); assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  for (const [name, body] of [['x.html', '<script>1</script>'], ['evil.pdf', 'MZ nope'], ['p.svg', '<svg/>']]) assert.equal((await t.act({ action: 'add-doc-file', document_id: id, filename: name, content_base64: Buffer.from(body).toString('base64') })).statusCode, 400, name);
  const path = await docPath(id); const token = path.split('/')[2]; const v = createBrowser(app);
  assert.match((await v.get(path)).body, /scope\.pdf/);
  const pub = await v.get(`/d/${token}/files/${add.id}`); assert.equal(pub.statusCode, 200); assert.equal(pub.rawPayload.equals(PDF), true);
  const id2 = await issue(t);
  assert.equal((await v.get(`/d/${(await docPath(id2)).split('/')[2]}/files/${add.id}`)).statusCode, 404, 'a file of another document');
  assert.equal((await v.get(`/d/${'0'.repeat(32)}/files/${add.id}`)).statusCode, 404);
  const o = await tenant('other@example.com');
  assert.equal((await o.b.get(`/crm/doc-files/${add.id}?project=${o.projectId}`)).statusCode, 404);
  assert.equal((await o.act({ action: 'remove-doc-file', file_id: add.id })).statusCode, 404);
});

test('D-A6-020: each recipient has their own link, view count and answer; the estimate takes the first answer', async () => {
  const t = await tenant(); const id = await issue(t, { kind: 'estimate' });
  const r1 = await t.must({ action: 'add-recipient', document_id: id, name: 'Sam', email: 'sam@example.com' });
  const r2 = await t.must({ action: 'add-recipient', document_id: id, name: 'Adj', email: 'adj@example.com' });
  assert.notEqual((await one('SELECT token_hash FROM crm_doc_recipients WHERE id=?', [r1.id])).token_hash, r1.public_path.split('/')[2], 'only the hash is kept');
  const v = createBrowser(app);
  assert.equal((await v.get(r1.public_path)).statusCode, 200); await v.get(r1.public_path);
  assert.equal(Number((await one('SELECT view_count FROM crm_doc_recipients WHERE id=?', [r1.id])).view_count), 2);
  assert.equal((await v.post(r1.public_path, { answer: 'accepted' }, { accept: 'application/json' })).statusCode, 200);
  assert.equal((await v.post(r2.public_path, { answer: 'declined' }, { accept: 'application/json' })).statusCode, 200);
  assert.equal((await one('SELECT answer FROM crm_doc_recipients WHERE id=?', [r2.id])).answer, 'declined');
  assert.equal((await pay.readDocument(t.scope, id)).status, 'accepted');
  assert.equal((await v.get(`/d/${'1'.repeat(32)}`)).statusCode, 404);
  await t.must({ action: 'remove-recipient', recipient_id: r2.id });
  assert.equal((await v.get(r2.public_path)).statusCode, 404);
  const o = await tenant('other@example.com');
  assert.equal((await o.act({ action: 'add-recipient', document_id: id, email: 'x@example.com' })).statusCode, 404);
});

test('D-A6-027: editing a part-paid invoice keeps every payment, writes history, and never goes below what was paid', async () => {
  const t = await tenant(); const id = await issue(t);
  await pay.recordPayment(t.scope, { document_id: id, amount: '80.00', method: 'check', request_key: randomUUID() });
  let d = await pay.readDocument(t.scope, id);
  const r = await t.must({ action: 'revise-invoice', document_id: id, revision: d.revision, reason: 'One more bundle', lines: JSON.stringify([{ id: d.lines[0].id, description: 'Shingles', quantity: '3', unit_price: '100.00', taxable: '1' }]) });
  assert.deepEqual([r.total_cents, r.paid_cents, r.status, r.revision_no], [31800, 8000, 'partial', 1]);
  d = await pay.readDocument(t.scope, id);
  assert.equal(d.payments.length, 1); assert.equal(Number(d.paid_cents), 8000);
  const low = await t.act({ action: 'revise-invoice', document_id: id, reason: 'oops', lines: JSON.stringify([{ id: d.lines[0].id, description: 'Shingles', quantity: '0.5', unit_price: '100.00', taxable: '1' }]) });
  assert.equal(low.statusCode, 409); assert.equal(Number((await pay.readDocument(t.scope, id)).total_cents), 31800);
  assert.equal((await t.act({ action: 'revise-invoice', document_id: id, revision: 1, reason: 'stale', lines: JSON.stringify([{ id: d.lines[0].id, description: 'Shingles', quantity: '1', unit_price: '90', taxable: '0' }]) })).statusCode, 409);
  const done = await t.must({ action: 'revise-invoice', document_id: id, reason: 'Agreed to the amount paid', lines: JSON.stringify([{ id: d.lines[0].id, description: 'Shingles', quantity: '1', unit_price: '80.00', taxable: '0' }]) });
  assert.equal(done.status, 'paid');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_invoice_revisions WHERE document_id=?', [id])).n), 2);
  assert.equal((await t.act({ action: 'revise-invoice', document_id: id, reason: 'again', lines: '[{"description":"x","quantity":"1","unit_price":"1"}]' })).statusCode, 409, 'a paid invoice');
  const o = await tenant('other@example.com');
  assert.equal((await o.act({ action: 'revise-invoice', document_id: id, reason: 'nope', lines: '[{"description":"x","quantity":"1","unit_price":"1"}]' })).statusCode, 404);
});

test('GHL-145: link a document to the same customer\'s deal, not another customer\'s', async () => {
  const t = await tenant(); const id = await draft(t);
  const stage = await stageOf(t);
  const opp = await crm.createOpportunityTx(t.scope, { contact_id: t.contact.id, stage_id: stage, title: 'Roof repair' });
  assert.equal((await t.must({ action: 'link-deal', document_id: id, opportunity_id: opp.id })).opportunity_id, opp.id);
  const c2 = await crm.createContactTx(t.scope, { name: 'Lee', email: 'lee@example.com' });
  const opp2 = await crm.createOpportunityTx(t.scope, { contact_id: c2.id, stage_id: stage, title: 'Other' });
  assert.equal((await t.act({ action: 'link-deal', document_id: id, opportunity_id: opp2.id })).statusCode, 404);
  assert.equal((await t.must({ action: 'link-deal', document_id: id, opportunity_id: '' })).opportunity_id, null);
});

test('GHL-149 and D-A6-028: merge fields are filled when sent; tax IDs print and are frozen on the sent paper', async () => {
  const t = await tenant();
  await t.must({ action: 'save-settings', business_name: 'Acme Roofing', doc_tax_id: '12-3456789' });
  await t.must({ action: 'save-contact-tax-id', contact_id: t.contact.id, tax_id: 'CL-99' });
  const d = await pay.createDocument(t.scope, { kind: 'estimate', contact_id: t.contact.id, title: 'Roof' });
  await pay.addLine(t.scope, { document_id: d.id, description: '{{contact.first_name}}, 2.5 squares', quantity: '2.5', unit_price: '10.00' });
  await pay.finalize(t.scope, { document_id: d.id });
  const view = await pay.readDocument(t.scope, d.id);
  assert.equal(view.lines[0].description, 'Ivy, 2.5 squares'); assert.equal(Number(view.lines[0].line_total_cents), 2500);
  await t.must({ action: 'save-contact-tax-id', contact_id: t.contact.id, tax_id: 'CL-100' });
  const page = await createBrowser(app).get(await docPath(d.id));
  assert.match(page.body, /Tax ID: 12-3456789/); assert.match(page.body, /Tax ID: CL-99/); assert.doesNotMatch(page.body, /CL-100/);
});

test('D-A6-026: the project\'s own words and logo place print on the customer page', async () => {
  const t = await tenant();
  await t.must({ action: 'save-layout', label_invoice: 'Bill', label_billed_to: 'Bill to', logo_position: 'none', color: '#336699' });
  const id = await issue(t);
  const body = (await createBrowser(app).get(await docPath(id))).body;
  assert.match(body, /class="docb-type">Bill</); assert.match(body, /Bill to/); assert.match(body, /--doc-brand: #336699/);
  assert.equal((await (await member(t, 'm@example.com')).act({ action: 'save-layout', label_invoice: 'X' })).statusCode, 403);
});
