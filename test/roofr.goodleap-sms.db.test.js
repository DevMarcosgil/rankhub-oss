// test/roofr.goodleap-sms.db.test.js - GoodLeap + SMS (owner order Nov 29 2026) against the database:
// the GoodLeap connect (sealed at rest, state honest: credentials saved - verification pending), the Offer
// financing toggle (refused without a connection, offered on the proposal once connected), the proposal text
// dialog (typed text / text template / preview), invoice by text through the phone send gate, and the
// not-configured refusal everywhere. Needs TEST_DATABASE_URL.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-goodleap-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { goodleapSaved, goodleapState } = await import('../src/field/goodleap.js');
const { textingConfigured, TEXTING_NOT_CONFIGURED } = await import('../src/crm/phone/provider.js');
const proposals = await import('../src/field/proposals.js');
const compose = await import('../src/field/email-compose.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const msg = await import('../src/crm/messaging.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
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
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, b, act, must };
}
const twilio = (t) => saveProjectConnection(t.workspaceId, t.projectId, 'twilio', { account_sid: 'AC00000000000000000000000000000000', auth_token: 'test-token' });
const goodleap = (t) => saveProjectConnection(t.workspaceId, t.projectId, 'goodleap', { username: 'marcos-shop', password: 's3cret-value' });
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}

test('GoodLeap connect: the settings POST stores the login sealed; the state is honest and never carries the password', async () => {
  const t = await tenant('gl-a@example.com');
  assert.equal(await goodleapSaved(t.scope), false);
  assert.deepEqual(await goodleapState(t.scope), { saved: false, username: '', label: 'Not connected' });
  // a missing password is refused by the route and stores nothing
  const bad = await t.b.post('/settings/connections', { project: t.projectId, kind: 'goodleap', username: 'marcos-shop', password: '' });
  assert.equal(await goodleapSaved(t.scope), false, `nothing stored: ${bad.statusCode}`);
  const r = await t.b.post('/settings/connections', { project: t.projectId, kind: 'goodleap', username: 'marcos-shop', password: 's3cret-value' });
  assert.ok([200, 302, 303].includes(r.statusCode), `saved: ${r.statusCode}`);
  const row = await one("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='goodleap'", [t.workspaceId, t.projectId]);
  assert.ok(row, 'the connection row exists');
  assert.ok(!JSON.stringify(row.encrypted_config).includes('s3cret-value'), 'the password is sealed at rest, never stored in plain text');
  const st = await goodleapState(t.scope);
  assert.equal(st.saved, true); assert.equal(st.username, 'marcos-shop');
  assert.equal(st.label, 'Credentials saved — verification pending', 'no live verification is claimed');
  assert.ok(!JSON.stringify(st).includes('s3cret-value'), 'the state never carries the password');
  const page = (await t.b.get(`/settings/connections?project=${t.projectId}`)).body;
  assert.match(page, /GoodLeap financing/); assert.match(page, /Credentials saved/);
});

test('Offer financing: refused without a GoodLeap login; with one, the toggle saves and the proposal offers the GoodLeap line', async () => {
  const t = await tenant('gl-b@example.com'); const f = await seedRoofr(t);
  const made = await draft(t, f);
  await assert.rejects(() => proposals.updateProposal(t.scope, { id: made.id, revision: 1, setting__offer_financing: '1' }), /Connect GoodLeap first/);
  let view = await proposals.readProposal(t.scope, made.id);
  assert.equal(view.offer_financing, false); assert.deepEqual(view.financing, { on: false, connected: false, offered: false });
  assert.ok(!view.offer_notes.some(n => n.includes('GoodLeap')));
  await goodleap(t);
  await proposals.updateProposal(t.scope, { id: made.id, revision: 1, setting__offer_financing: '1' });
  view = await proposals.readProposal(t.scope, made.id);
  assert.equal(view.offer_financing, true);
  assert.deepEqual(view.financing, { on: true, connected: true, offered: true });
  assert.ok(view.offer_notes.some(n => n.includes('Financing is available through GoodLeap')), 'the customer surface offers financing');
  // turning it back off removes the line; disconnecting (row deleted) also stops the offer even while the setting is on
  await proposals.updateProposal(t.scope, { id: made.id, revision: 2, setting__offer_financing: '0' });
  view = await proposals.readProposal(t.scope, made.id);
  assert.equal(view.financing.offered, false); assert.ok(!view.offer_notes.some(n => n.includes('GoodLeap')));
  await proposals.updateProposal(t.scope, { id: made.id, revision: 3, setting__offer_financing: '1' });
  await q("DELETE FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='goodleap'", [t.workspaceId, t.projectId]);
  view = await proposals.readProposal(t.scope, made.id);
  assert.deepEqual(view.financing, { on: true, connected: false, offered: false }, 'the setting stays, the offer stops');
  const html = (await t.b.get(`/field/proposal?project=${t.projectId}&id=${made.id}`)).body;
  assert.match(html, /Offer financing \(GoodLeap\)/); assert.match(html, /Connect GoodLeap under Settings/);
});

test('textingConfigured: flag off and no connection is not configured; either one configures it', async () => {
  const t = await tenant('gl-c@example.com');
  const was = config.crm.twilioEnabled;
  try {
    config.crm.twilioEnabled = false;
    assert.equal(await textingConfigured(t.workspaceId, t.projectId), false);
    await twilio(t);
    assert.equal(await textingConfigured(t.workspaceId, t.projectId), true, 'a saved Twilio connection configures texting');
    const u = await tenant('gl-d@example.com');
    config.crm.twilioEnabled = true;
    assert.equal(await textingConfigured(u.workspaceId, u.projectId), true, 'the flag alone configures texting');
  } finally { config.crm.twilioEnabled = was; }
});

test('proposal text dialog: preview writes nothing; a typed text and a text template send through the gate', async () => {
  const t = await tenant('gl-e@example.com'); const f = await seedRoofr(t);
  const made = await draft(t, f);
  await q('UPDATE crm_contacts SET phone=? WHERE workspace_id=? AND email=?', ['(859) 555-0100', t.workspaceId, 'dana@example.com']);
  await twilio(t); // configured by connection; the send flag stays off, so the gate blocks with its reason
  const pv = await t.must('proposal', { action: 'preview-text', id: made.id, revision: 1, body: 'Hi @customer_name, proposal @number is ready' });
  assert.equal(pv.preview, true); assert.equal(pv.to, '+18595550100');
  assert.match(pv.text, /^Hi Dana, proposal P-0001 is ready\n/); assert.match(pv.text, /\/p\/your-private-link$/);
  assert.equal((await proposals.readProposal(t.scope, made.id)).status, 'draft', 'a preview never makes the draft ready');
  assert.equal((await q('SELECT id FROM crm_messages WHERE workspace_id=?', [t.workspaceId])).length, 0, 'a preview writes no message');
  const r = await t.must('proposal', { action: 'send-text', id: made.id, revision: 1, body: 'Hi @customer_name, proposal @number is ready' });
  const m = await one('SELECT * FROM crm_messages WHERE id=?', [r.message_id]);
  assert.match(m.body, /^Hi Dana, proposal P-0001 is ready\n/); assert.match(m.body, /\/p\/[a-f0-9]{32}$/, 'the real link, last');
  assert.notEqual(m.status, 'sent'); assert.ok(m.blocked_reason || m.status !== 'queued', 'the gate state is on the message');
  // a saved text template (channel sms) fills the message - no add-on gate anywhere
  const tpl = await msg.saveTemplate(t.scope, { channel: 'sms', name: 'Proposal ready', body: 'Hello @customer_name, your proposal @number from @business is ready.' });
  const r2 = await t.must('proposal', { action: 'send-text', id: made.id, template: `snippet:${tpl.id}` });
  const m2 = await one('SELECT * FROM crm_messages WHERE id=?', [r2.message_id]);
  assert.match(m2.body, /^Hello Dana, your proposal P-0001/); assert.match(m2.body, /\/p\/[a-f0-9]{32}$/);
  const html = (await t.b.get(`/field/proposal?project=${t.projectId}&id=${made.id}`)).body;
  assert.match(html, /Write the text/); assert.match(html, /Text template/);
});

test('invoice by text: not configured is a 409 naming what is missing; no phone is named; configured drafts through the gate', async () => {
  const t = await tenant('gl-f@example.com');
  const was = config.crm.twilioEnabled;
  try {
    config.crm.twilioEnabled = false;
    const ivy = await crm.createContactTx(t.scope, { name: 'Ivy Invoice', email: 'ivy@example.com', phone: '(859) 555-0142' });
    const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: ivy.id, title: 'Reroof', tax_rate: '0', due_date: '2030-01-01' });
    await pay.addLine(t.scope, { document_id: d.id, description: 'Shingles', quantity: '1', unit_price: '250.00' });
    await pay.finalize(t.scope, { document_id: d.id });
    await assert.rejects(() => compose.composeInvoiceText(t.scope, { document_id: d.id }), (e) => e.statusCode === 409 && /not configured/i.test(e.message) && e.message === TEXTING_NOT_CONFIGURED);
    await twilio(t);
    const r = await compose.composeInvoiceText(t.scope, { document_id: d.id });
    assert.equal(r.to, '+18595550142');
    const m = await one('SELECT * FROM crm_messages WHERE id=?', [r.message_id]);
    assert.equal(m.channel, 'sms'); assert.match(m.body, /^Ivy, invoice .* has a balance of \$250\.00, due 2030-01-01\. View and pay here: /);
    assert.match(m.body, /\/d\/[a-f0-9]{32}$/); assert.notEqual(m.status, 'sent', 'the gate decides; nothing is shown as sent');
    // preview: the exact text, nothing written
    const before = (await q('SELECT id FROM crm_messages WHERE workspace_id=?', [t.workspaceId])).length;
    const pv = await compose.composeInvoiceText(t.scope, { document_id: d.id, preview: '1', body: 'Hi @customer_name, @amount_due is due @due_date.' });
    assert.equal(pv.preview, true); assert.match(pv.text, /^Hi Ivy, \$250\.00 is due 2030-01-01\.\n/); assert.match(pv.text, /\/d\/your-private-link$/);
    assert.equal((await q('SELECT id FROM crm_messages WHERE workspace_id=?', [t.workspaceId])).length, before, 'a preview writes no message');
    // a customer without a phone is named, not silently skipped
    const noPhone = await crm.createContactTx(t.scope, { name: 'No Phone', email: 'nophone@example.com' });
    const d2 = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: noPhone.id, title: 'Gutters', tax_rate: '0', due_date: '2030-01-01' });
    await pay.addLine(t.scope, { document_id: d2.id, description: 'Gutters', quantity: '1', unit_price: '10.00' });
    await pay.finalize(t.scope, { document_id: d2.id });
    await assert.rejects(() => compose.composeInvoiceText(t.scope, { document_id: d2.id }), /no phone number/i);
    // the payments page carries the text panel next to the email one
    const html = (await t.b.get(`/crm/payments?project=${t.projectId}&tab=invoices&doc=${d.id}`)).body;
    assert.match(html, /Text this invoice/); assert.match(html, /Email this invoice/);
  } finally { config.crm.twilioEnabled = was; }
});
