// test/roofr.send-dialogs.db.test.js - Roofr L5 send dialogs (RX-w8-32, RX-w4-15, RX-w4-41, RX-w5-25, and the change order / PDF Signer emails):
// every dialog writes ONE message through the existing guarded door with Cc and a job file; a bad Cc is refused, a suppressed Cc is not mailed,
// a file of another job is refused, a role without the permission is refused, and with the Outbound email switch off nothing is queued.
// The send step is run with a STUB (no SMTP). Needs TEST_DATABASE_URL.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-send-dlg-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, hashPassword, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const mail = await import('../src/crm/doc-email.js');
const compose = await import('../src/field/email-compose.js');
const proposals = await import('../src/field/proposals.js');
const documents = await import('../src/field/documents.js');
const docSend = await import('../src/field/doc-send.js');
const msg = await import('../src/crm/messaging.js');
const templates = await import('../src/crm/doc-templates.js');
const wo = await import('../src/field/work-orders.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS dialogs' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `dlg-${workspaceId}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const cookie = (uid) => `rh_session=${signSession({ uid, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  const b = createBrowser(app, { cookie: cookie(userId) });
  const url = (tool) => `/field/${tool}?format=json&project=${projectId}`;
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, projectId, userId, scope, b, must, cookie, url };
}
const on = (t) => mail.setOutboundEmail(t.scope, '1');
const upload = async (t, jobId, name = 'Scope.pdf') => (await documents.uploadDocument(t.scope, { job_id: jobId, access: 'team', file: { upload: true, filename: name, mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4\nhello\n') } })).ids[0];
const jobFor = async (t, contactId, code = '26-01-Elm') => Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address, contact_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, code, '12 Elm St', contactId])).insertId);
const optOut = (t, contact) => q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,?,?,?,?,'revoked',1,'test')", [contact.id, 'email', t.workspaceId, t.projectId, contact.email]);
const viewer = async (t) => {
  const { hashPassword: hp } = await import('../src/auth.js');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'viewer@example.com', hp('longenough123'), 'viewer', 'viewer']);
  return { workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId, role: 'viewer' };
};
async function invoice(t, customer) {
  const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: customer.id, title: 'Reroof', tax_rate: '0', due_date: '2030-01-01', field_job_id: undefined });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Shingles', quantity: '1', unit_price: '250.00' });
  await pay.finalize(t.scope, { document_id: d.id });
  return d.id;
}

test('invoice email: Cc and a job file ride on ONE queued message; the send step is handed both; a Cc that opted out is not mailed', async () => {
  const t = await tenant();
  const customer = await crm.createContactTx(t.scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  const out = await crm.createContactTx(t.scope, { name: 'Opt Out', email: 'optout@example.com' }); await optOut(t, out);
  const job = await jobFor(t, customer.id); const file = await upload(t, job);
  const id = await invoice(t, customer); await q('UPDATE crm_documents SET field_job_id=? WHERE id=?', [job, id]);
  await on(t);
  const r = await compose.composeInvoiceEmail(t.scope, { document_id: String(id), cc: 'boss@example.com, optout@example.com', bcc: 'audit@example.com', attach: String(file), subject: 'Invoice @number\r\nBcc: evil@example.com', body: 'Hi @customer_name', button_label: 'Pay now' });
  assert.equal(r.drafted, false); assert.equal(r.attachments, 1); assert.deepEqual(r.copies_skipped.map(s => s.address), ['optout@example.com']);
  const rows = await q("SELECT id, destination, subject, body, cc, bcc, status, body_html FROM crm_messages WHERE channel='email'");
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'queued'); assert.equal(rows[0].cc, 'boss@example.com'); assert.equal(rows[0].bcc, 'audit@example.com');
  assert.ok(!/[\r\n]/.test(rows[0].subject), 'a subject is one line'); assert.match(rows[0].body, /Pay now:\nhttp/); // the test app address is http, so no HTML button copy (an https address gets one: see the pure test)
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_message_files WHERE message_id=?', [rows[0].id]))[0].n), 1);
  // the opt-out arrives AFTER queueing: the send step screens again
  const late = await crm.createContactTx(t.scope, { name: 'Late', email: 'late@example.com' });
  await q('UPDATE crm_messages SET cc=? WHERE id=?', ['boss@example.com, late@example.com', rows[0].id]); await optOut(t, late);
  const calls = [];
  const sent = await mail.sendQueued(rows[0].id, { send: async (x) => { calls.push(x); return { sent: true }; } });
  assert.equal(sent.sent, true); assert.deepEqual(calls[0].cc, ['boss@example.com']); assert.deepEqual(calls[0].bcc, ['audit@example.com']);
  assert.equal(calls[0].attachments.length, 1); assert.equal(calls[0].attachments[0].filename, 'Scope.pdf');
});

test('invoice email: a bad Cc is refused, a file of another job is refused, a preview writes nothing, switch off = nothing queued', async () => {
  const t = await tenant();
  const customer = await crm.createContactTx(t.scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  const other = await crm.createContactTx(t.scope, { name: 'Other', email: 'other@example.com' });
  const job = await jobFor(t, customer.id); const job2 = await jobFor(t, other.id, '26-02-Oak'); const foreign = await upload(t, job2, 'Other.pdf');
  const id = await invoice(t, customer); await q('UPDATE crm_documents SET field_job_id=? WHERE id=?', [job, id]);
  await assert.rejects(() => compose.composeInvoiceEmail(t.scope, { document_id: String(id), cc: 'a@example.com, nope' }), /not an email/);
  await assert.rejects(() => compose.composeInvoiceEmail(t.scope, { document_id: String(id), cc: 'a@example.com\nBcc: x@example.com' }), /not an email/);
  await assert.rejects(() => compose.composeInvoiceEmail(t.scope, { document_id: String(id), cc: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`).join(',') }), /At most 10/);
  await on(t);
  await assert.rejects(() => compose.composeInvoiceEmail(t.scope, { document_id: String(id), attach: String(foreign) }), (e) => e.statusCode === 404);
  const pv = await compose.composeInvoiceEmail(t.scope, { document_id: String(id), preview: '1', cc: 'boss@example.com' });
  assert.equal(pv.preview, true); assert.deepEqual(pv.cc, ['boss@example.com']); assert.match(pv.text, /View and pay your invoice|Open it here/);
  await mail.setOutboundEmail(t.scope, '0');
  const off = await compose.composeInvoiceEmail(t.scope, { document_id: String(id), cc: 'boss@example.com' });
  assert.equal(off.drafted, true);
  const rows = await q("SELECT status, blocked_reason FROM crm_messages");
  assert.deepEqual(rows.map(r => [r.status, r.blocked_reason]), [['blocked', mail.OFF_DETAIL]]);
  assert.equal((await q("SELECT id FROM jobs WHERE type=?", [mail.DOC_EMAIL_JOB])).length, 0, 'nothing queued');
});

test('work order email: To is the crew lead, Cc and a job file ride on the queued message, a snippet fills the message', async () => {
  const t = await tenant(); await on(t);
  const customer = await crm.createContactTx(t.scope, { name: 'Ivy', email: 'ivy@example.com' });
  const lead = await wo.createCrewLead(t.scope, { name: 'Rae Lead', email: 'rae@example.com' });
  const job = await jobFor(t, customer.id); const file = await upload(t, job);
  const made = await wo.createWorkOrder(t.scope, { job_id: String(job), title: 'Tear-off', crew_lead_contact_id: String(lead.id) });
  const sn = await q("INSERT INTO crm_message_templates (workspace_id, project_id, name, channel, subject, body) VALUES (?,?,?,?,?,?)", [t.workspaceId, t.projectId, 'Crew note', 'email', 'Work order for @job_address', 'Hi @crew_lead_name, bring the ladder.']);
  const choices = await compose.dialogChoices(t.scope, 'work_order', { jobId: job });
  assert.ok(choices.templates.some(c => c.value === `snippet:${sn.insertId}`)); assert.equal(choices.files.length, 1);
  const r = await compose.composeWorkOrderEmail(t.scope, { work_order_id: String(made.id), cc: 'pat@example.com', attach: String(file), template: `snippet:${sn.insertId}` }, { send: { translate: async () => null, calendarSync: async () => null } });
  assert.equal(r.drafted, false); assert.equal(r.attachments, 1);
  const [m] = await q("SELECT id, destination, subject, body, cc, status FROM crm_messages");
  assert.equal(m.destination, 'rae@example.com'); assert.equal(m.cc, 'pat@example.com'); assert.equal(m.status, 'queued'); assert.match(m.subject, /12 Elm St/); assert.match(m.body, /Hi Rae, bring the ladder\./);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_message_files WHERE message_id=?', [m.id]))[0].n), 1);
  const foreignJob = await jobFor(t, customer.id, '26-03-Pine'); const foreign = await upload(t, foreignJob, 'Foreign.pdf');
  const made2 = await wo.createWorkOrder(t.scope, { job_id: String(job), title: 'Second', crew_lead_contact_id: String(lead.id) });
  await assert.rejects(() => compose.composeWorkOrderEmail(t.scope, { work_order_id: String(made2.id), attach: String(foreign) }), (e) => e.statusCode === 404);
  assert.equal((await wo.readWorkOrder(t.scope, made2.id)).sent, false, 'a refused file stops before the work order is marked sent');
});

test('CRM composer: a job file of the contact is attached to the draft; a file of another contact\'s job is refused', async () => {
  const t = await tenant();
  const a = await crm.createContactTx(t.scope, { name: 'Ann', email: 'ann@example.com' }); const b = await crm.createContactTx(t.scope, { name: 'Bob', email: 'bob@example.com' });
  const ja = await jobFor(t, a.id); const jb = await jobFor(t, b.id, '26-02-Oak'); const fa = await upload(t, ja); const fb = await upload(t, jb, 'Bobs.pdf');
  const conv = await msg.openConversation(t.scope, { contact_id: String(a.id), channel: 'email' });
  const d = await msg.saveDraft(t.scope, { conversation_id: conv.id, subject: 'Hi', body: 'See attached', cc: 'x@example.com', attach: String(fa) });
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_message_files WHERE message_id=?', [d.id]))[0].n), 1);
  await assert.rejects(() => msg.saveDraft(t.scope, { conversation_id: conv.id, subject: 'Hi', body: 'x', attach: String(fb) }), (e) => e.statusCode === 404);
});

async function draftProposal(t, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}

test('proposal email dialog: Cc, co-signer message and a job file; a bad Cc, a foreign file and a viewer are refused; preview changes nothing', async () => {
  const t = await tenant(); const f = await seedRoofr(t); const made = await draftProposal(t, f);
  const file = await upload(t, f.job.id);
  const cos = await proposals.updateProposal(t.scope, { id: made.id, revision: 1, cosigner_name: 'Sam Co', cosigner_email: 'sam@example.com' });
  const rev = cos.revision ?? 2;
  await on(t);
  await assert.rejects(() => proposals.deliverProposal(t.scope, { id: made.id, channel: 'email', revision: rev, cc: 'nope' }), /not an email/);
  const other = await crm.createContactTx(t.scope, { name: 'Z', email: 'z@example.com' }); const fj = await jobFor(t, other.id, '26-09-Far'); const foreign = await upload(t, fj, 'Far.pdf');
  await assert.rejects(() => proposals.deliverProposal(t.scope, { id: made.id, channel: 'email', revision: rev, attach: String(foreign) }), (e) => e.statusCode === 404);
  assert.equal((await proposals.readProposal(t.scope, made.id)).status, 'draft', 'a refused send never freezes the draft');
  const pv = await proposals.deliverProposal(t.scope, { id: made.id, channel: 'email', revision: rev, preview: '1', cc: 'boss@example.com', include_cosigner: '1' });
  assert.equal(pv.preview, true); assert.equal(pv.cosigner_to, 'sam@example.com'); assert.equal((await proposals.readProposal(t.scope, made.id)).status, 'draft');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_messages'))[0].n), 0, 'a preview writes no message');
  const r = await proposals.deliverProposal(t.scope, { id: made.id, channel: 'email', revision: rev, cc: 'boss@example.com', bcc: 'audit@example.com', include_cosigner: '1', attach: String(file), subject: 'Proposal @number', body: 'Please review @number, @customer_name.' });
  assert.equal(r.attachments, 1); assert.equal(r.cosigner.to, 'sam@example.com');
  const rows = await q("SELECT destination, cc, bcc, body, status FROM crm_messages ORDER BY id");
  assert.deepEqual(rows.map(m => [m.destination, m.cc, m.status]), [['dana@example.com', 'boss@example.com', 'queued'], ['sam@example.com', '', 'queued']]);
  assert.match(rows[0].body, /Please review P-0001, Dana\./);
  assert.equal((await proposals.listSends(t.scope, made.id)).length, 2);
  const v = await viewer(t); const vb = createBrowser(app, { cookie: t.cookie(v.userId) });
  const denied = await vb.post(t.url('proposal'), { action: 'send-email', id: made.id, cc: 'a@example.com' });
  assert.equal(denied.statusCode, 403);
});

test('proposal email dialog: switch off = refused with the clear message, nothing queued, the draft stays a draft', async () => {
  const t = await tenant(); const f = await seedRoofr(t); const made = await draftProposal(t, f);
  await assert.rejects(() => proposals.deliverProposal(t.scope, { id: made.id, channel: 'email', revision: 1, cc: 'boss@example.com' }), (e) => e.statusCode === 409 && e.message === mail.OFF_DETAIL);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_messages'))[0].n), 0);
  assert.equal((await proposals.readProposal(t.scope, made.id)).status, 'draft');
});

test('change order email: the EDITED template, Cc and a job file; switch off refuses and changes nothing; a viewer is refused by the tool', async () => {
  const t = await tenant(); const f = await seedRoofr(t); const made = await draftProposal(t, f);
  await proposals.sendProposal(t.scope, { id: made.id, revision: 1 });
  await q("UPDATE field_proposals SET status='signed', chosen_option='good' WHERE id=?", [made.id]);
  const co = await proposals.createChangeOrder(t.scope, { proposal_id: made.id, description: 'Decking', lines: [{ description: 'Decking', qty: 3, unit: 'each', unit_price: '150.00' }] });
  await templates.saveDocTemplate(t.scope, { key: 'doc_change_order', subject: 'CO {{number}} edited', body: 'Edited wording for {{customer_name}}.\n\n{{button}}' });
  const file = await upload(t, f.job.id);
  await assert.rejects(() => docSend.emailChangeOrder(t.scope, { co_id: String(co.id) }), (e) => e.statusCode === 409 && e.message === mail.OFF_DETAIL);
  assert.equal((await q('SELECT status FROM field_change_orders WHERE id=?', [co.id]))[0].status, 'draft', 'a refused send does not make it ready');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_messages'))[0].n), 0);
  await on(t);
  await assert.rejects(() => docSend.emailChangeOrder(t.scope, { co_id: String(co.id), cc: 'bad' }), /not an email/);
  const r = await docSend.emailChangeOrder(t.scope, { co_id: String(co.id), cc: 'boss@example.com', attach: String(file) });
  const m = await one('SELECT * FROM crm_messages WHERE id=?', [r.message_id]);
  assert.equal(m.subject, `CO ${co.number} edited`); assert.match(m.body, /Edited wording for Dana\./); assert.match(m.body, /\/c\/[a-f0-9]{32}/);
  assert.equal(m.cc, 'boss@example.com'); assert.equal(m.status, 'queued'); assert.match(m.body, /View Change Order:\nhttp/);
  assert.equal((await q('SELECT status FROM field_change_orders WHERE id=?', [co.id]))[0].status, 'sent');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_message_files WHERE message_id=?', [m.id]))[0].n), 1);
  const v = await viewer(t); const vb = createBrowser(app, { cookie: t.cookie(v.userId) });
  assert.equal((await vb.post(t.url('proposal'), { action: 'email-change-order', co_id: co.id })).statusCode, 403);
});

test('PDF Signer email: the EDITED template and the signing link; switch off creates no request; a viewer is refused; a foreign file is refused', async () => {
  const t = await tenant();
  const customer = await crm.createContactTx(t.scope, { name: 'Ivy', email: 'ivy@example.com' });
  const job = await jobFor(t, customer.id); const doc = await upload(t, job, 'Authorization.pdf'); const file = await upload(t, job, 'Extra.pdf');
  await templates.saveDocTemplate(t.scope, { key: 'doc_pdf_signer', subject: 'Sign {{document_name}} now', body: 'Edited signer wording for {{customer_name}}.\n\n{{button}}' });
  const input = { document_id: String(doc), signer_name: 'Sam Signer', signer_email: 'sam@example.com', cc: 'boss@example.com' };
  await assert.rejects(() => docSend.emailSignatureRequest(t.scope, input), (e) => e.statusCode === 409 && e.message === mail.OFF_DETAIL);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_document_sign_requests'))[0].n), 0, 'no request is made while the switch is off');
  await on(t);
  const v = await viewer(t);
  await assert.rejects(() => docSend.emailSignatureRequest(v, input), (e) => e.statusCode === 403);
  const jobB = await jobFor(t, customer.id, '26-07-Far'); const foreign = await upload(t, jobB, 'Far.pdf');
  await assert.rejects(() => docSend.emailSignatureRequest(t.scope, { ...input, attach: String(foreign) }), (e) => e.statusCode === 404);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM field_document_sign_requests'))[0].n), 0);
  const r = await docSend.emailSignatureRequest(t.scope, { ...input, attach: String(file) });
  const m = await one('SELECT * FROM crm_messages WHERE id=?', [r.message_id]);
  assert.equal(m.destination, 'sam@example.com'); assert.equal(m.subject, 'Sign Authorization.pdf now'); assert.match(m.body, /Edited signer wording for Sam\./); assert.match(m.body, /\/sign\/[A-Za-z0-9_-]{43}/);
  assert.equal(m.cc, 'boss@example.com'); assert.equal(m.status, 'queued');
  assert.equal((await q("SELECT status FROM field_document_sign_requests"))[0].status, 'pending');
});

test('invoice marketing preview matches the stored formatted draft and plain text omits HTML', async () => {
  const t = await tenant();
  const customer = await crm.createContactTx(t.scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  const id = await invoice(t, customer);
  const input = { document_id: String(id), body: 'Hello **@customer_name**.\n\n- Due __soon__\n- <test>', subject: 'Invoice update', email_style: 'marketing' };
  const preview = await compose.composeInvoiceEmail(t.scope, { ...input, preview: '1' });
  assert.match(preview.html, /<strong>Ivy<\/strong>/);
  const page = await t.b.post('/crm/payments?project=' + t.projectId, { action: 'email-invoice', tab: 'invoices', ...input, preview: '1' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /title="Invoice email preview"/);
  assert.match(page.body, /Hello \*\*@customer_name\*\*/);
  assert.match(page.body, /name="subject"[^>]*value="Invoice update"/);
  assert.match(preview.text, /\/d\/your-private-link/);
  assert.match(preview.html, /<ul>/);
  assert.match(preview.html, /&lt;test&gt;/);
  assert.doesNotMatch(preview.text, /\*\*|__/);
  assert.equal((await q('SELECT id FROM crm_messages')).length, 0);
  await compose.composeInvoiceEmail(t.scope, input);
  const [draft] = await q('SELECT body, body_html FROM crm_messages');
  assert.match(draft.body_html, /<strong>Ivy<\/strong>/);
  assert.match(draft.body, /Hello Ivy/);
  const plain = await compose.composeInvoiceEmail(t.scope, { ...input, body: 'Hello @customer_name', email_style: 'plain', preview: '1' });
  assert.equal(plain.html, '');
  assert.match(plain.text, /Hello Ivy/);
  assert.match(plain.text, /\/d\/your-private-link/);
  await assert.rejects(compose.composeInvoiceEmail(t.scope, { ...input, email_style: 'unknown' }), /email style/i);
});
