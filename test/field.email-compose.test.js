// test/field.email-compose.test.js - Roofr walk lane L4 (RX-w4-15, 41), database: the typed invoice and work order emails go through the
// gated mail door. Outbound email off = a blocked draft and nothing is sent; on = queued, and the send step runs with a STUB (no SMTP).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const mail = await import('../src/crm/doc-email.js');
const compose = await import('../src/field/email-compose.js');
const wo = await import('../src/field/work-orders.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS compose' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `compose-${workspaceId}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const customer = await crm.createContactTx(scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  const cc = await crm.createContactTx(scope, { name: 'Pat Partner', email: 'pat@example.com' });
  return { scope, customer, cc };
}
const issued = async (t) => {
  const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.customer.id, title: 'Reroof', tax_rate: '0', due_date: '2030-01-01' });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Shingles', quantity: '1', unit_price: '250.00' });
  await pay.finalize(t.scope, { document_id: d.id });
  return d.id;
};
const setSwitch = (t, on) => mail.setOutboundEmail(t.scope, on ? '1' : '0');

test('invoice email: switch off = one blocked draft with real Cc, fields filled, nothing sent', async () => {
  const t = await setup(); const id = await issued(t);
  const sent = [];
  const r = await compose.composeInvoiceEmail(t.scope, { document_id: String(id), subject: 'Invoice @number', body: 'Hi @customer_name, @amount_due due @due_date.', button_label: 'Pay now', cc: 'pat@example.com, stranger@example.com' });
  assert.equal(r.drafted, true); assert.deepEqual(r.cc, ['pat@example.com', 'stranger@example.com']); assert.equal(r.results.length, 1);
  const rows = await q("SELECT destination, subject, body, status, blocked_reason FROM crm_messages WHERE channel='email' ORDER BY id");
  assert.deepEqual(rows.map(m => [m.destination, m.status]), [['ivy@example.com', 'blocked']]);
  assert.match(rows[0].body, /Hi Ivy, \$250\.00 due 2030-01-01\./); assert.match(rows[0].body, /Pay now:\nhttp/);
  assert.equal(rows[0].blocked_reason, mail.OFF_DETAIL);
  assert.equal(sent.length, 0);
});

test('invoice email: switch on = queued, and the send step (stubbed) is handed the message once', async () => {
  const t = await setup(); const id = await issued(t);
  await setSwitch(t, true);
  const r = await compose.composeInvoiceEmail(t.scope, { document_id: String(id) });
  assert.equal(r.drafted, false);
  const [m] = await q("SELECT id, status FROM crm_messages WHERE destination='ivy@example.com'");
  assert.equal(m.status, 'queued');
  const calls = [];
  const out = await mail.sendQueued(m.id, { send: async (x) => { calls.push(x); return { sent: true }; } });
  assert.equal(out.sent, true); assert.equal(calls.length, 1); assert.equal(calls[0].to, 'ivy@example.com'); assert.match(calls[0].subject, /^Invoice /);
  assert.deepEqual(await mail.sendQueued(m.id, { send: async () => { throw new Error('must not send twice'); } }), { skipped: true });
});

test('invoice email: a draft, a void invoice and a bad CC are refused; another workspace cannot reach it', async () => {
  const t = await setup();
  const draft = (await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.customer.id, title: 'x', tax_rate: '0' })).id;
  await assert.rejects(() => compose.composeInvoiceEmail(t.scope, { document_id: String(draft) }), /Issue the invoice first/);
  const id = await issued(t);
  await assert.rejects(() => compose.composeInvoiceEmail(t.scope, { document_id: String(id), cc: 'not-an-email' }), /not an email/);
  const other = await createWorkspaceWithOwner({ email: 'o2@example.com', password: 'longenough123', workspaceName: 'WS other' });
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [other.workspaceId, 'B', `other-${other.workspaceId}.example`]);
  await assert.rejects(() => compose.composeInvoiceEmail({ workspaceId: other.workspaceId, projectId: p2.insertId, userId: other.userId }, { document_id: String(id) }), /not found/i);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_messages'))[0].n), 0);
});

test('work order email: To is the crew lead, the send is stubbed, and the message carries the new private link', async () => {
  const t = await setup();
  const lead = await wo.createCrewLead(t.scope, { name: 'Rae Lead', email: 'rae@example.com' });
  const job = Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address, contact_id) VALUES (?,?,?,?,?)', [t.scope.workspaceId, t.scope.projectId, '26-01-Elm', '12 Elm St', t.customer.id])).insertId);
  const made = await wo.createWorkOrder(t.scope, { job_id: String(job), title: 'Tear-off', crew_lead_contact_id: String(lead.id) });
  const noLead = await wo.createWorkOrder(t.scope, { job_id: String(job), title: 'No lead' });
  await assert.rejects(() => compose.composeWorkOrderEmail(t.scope, { work_order_id: String(noLead.id) }), /crew lead/);
  await assert.rejects(() => compose.composeWorkOrderEmail(t.scope, { work_order_id: String(made.id), body: 'x'.repeat(8001) }), /Message/);
  assert.equal((await wo.readWorkOrder(t.scope, made.id)).sent, false, 'a bad message does not mark the order sent');
  const r = await compose.composeWorkOrderEmail(t.scope, { work_order_id: String(made.id), cc: 'pat@example.com' }, { send: { translate: async () => null, calendarSync: async () => null } });
  assert.equal(r.drafted, true);
  const rows = await q("SELECT destination, body, status FROM crm_messages ORDER BY id");
  assert.deepEqual(rows.map(m => [m.destination, m.status]), [['rae@example.com', 'blocked']]);
  assert.equal((await q("SELECT cc FROM crm_messages WHERE destination='rae@example.com'"))[0].cc, 'pat@example.com');
  assert.ok(rows[0].body.includes(r.url) && /Hello Rae,/.test(rows[0].body) && /12 Elm St/.test(rows[0].body));
  assert.equal((await wo.readWorkOrder(t.scope, made.id)).status, 'dispatched', 'the existing send ran');
});

// Roofr L5 (RX-w5-28): a saved template fills the email; only its own category is offered and accepted.
test('saved templates: Invoices category fills the invoice email; a template from another category is refused', async () => {
  const t = await setup(); const id = await issued(t);
  const ins = (name, category, subject, text) => q('INSERT INTO crm_email_templates (workspace_id, project_id, name, subject, category, content_style, blocks) VALUES (?,?,?,?,?,?,?)',
    [t.scope.workspaceId, t.scope.projectId, name, subject, category, 'plain', JSON.stringify([{ type: 'text', text, align: 'left' }])]);
  const inv = (await ins('Friendly invoice', 'Invoices', 'Your invoice, {{customer.first_name}}', 'Hi {{customer.first_name}}, balance @amount_due.')).insertId;
  const woTpl = (await ins('Crew note', 'Work orders', 'Crew', 'Crew text')).insertId;
  assert.deepEqual((await compose.templatesFor(t.scope, 'invoice')).map(x => x.name), ['Friendly invoice']);
  assert.deepEqual((await compose.templatesFor(t.scope, 'work_order')).map(x => x.name), ['Crew note']);
  assert.deepEqual(await compose.templatesFor(t.scope, 'nope'), []);
  await assert.rejects(() => compose.composeInvoiceEmail(t.scope, { document_id: String(id), template_id: String(woTpl) }), /Invoices category/);
  const r = await compose.composeInvoiceEmail(t.scope, { document_id: String(id), template_id: String(inv), subject: 'ignored', body: 'ignored' });
  assert.equal(r.subject, 'Your invoice, Ivy');
  const [m] = await q("SELECT body FROM crm_messages WHERE destination='ivy@example.com'");
  assert.match(m.body, /^Hi Ivy, balance \$250\.00\./);
  assert.doesNotMatch(m.body, /ignored/);
});
