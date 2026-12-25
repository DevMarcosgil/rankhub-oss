// test/field.proposal-send.db.test.js — RF-12 (Roofr re-audit 2026-10-30) against the database: send a proposal by email
// from the proposal page (gated by the workspace outbound-email switch, queued in the contact's conversation, recorded in
// field_proposal_sends with emailed_at), texts refused while texting is not configured for the project (no Twilio
// connection and CRM_TWILIO_ENABLED unset) and drafted through the phone send gate once configured, what is missing
// named, and the draft → sent → viewed → signed timeline. Needs TEST_DATABASE_URL (CI has MySQL).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-prop-send-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const proposals = await import('../src/field/proposals.js');
const docEmail = await import('../src/crm/doc-email.js');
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
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
async function draft(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  return proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
}

test('send by email: off while the workspace switch is off (409, the draft stays a draft); a customer without an email is named (400); on, it makes the draft ready, queues the email in the contact thread and records the send', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const off = await a.act('proposal', { action: 'send-email', id: made.id, revision: 1 });
  assert.equal(off.statusCode, 409); assert.equal(off.json().error, docEmail.OFF_DETAIL);
  assert.equal((await proposals.readProposal(a.scope, made.id)).status, 'draft', 'a refused send never freezes the draft');
  await docEmail.setOutboundEmail(a.scope, '1');
  const r = await a.must('proposal', { action: 'send-email', id: made.id, revision: 1 });
  assert.equal(r.channel, 'email'); assert.equal(r.to, 'dana@example.com'); assert.equal(r.made_ready, true); assert.equal(r.status, 'sent'); assert.equal(r.number, 'P-0001');
  const p = await proposals.readProposal(a.scope, made.id);
  assert.equal(p.status, 'sent'); assert.ok(p.emailed_at, 'emailed_at set'); assert.equal(p.texted_at, null);
  const m = await one('SELECT * FROM crm_messages WHERE id=?', [r.message_id]);
  assert.equal(m.channel, 'email'); assert.equal(m.direction, 'outbound'); assert.equal(m.status, 'queued'); assert.equal(m.destination, 'dana@example.com');
  assert.equal(m.subject, 'Proposal P-0001'); assert.match(m.body, /^Hello Dana,/); assert.match(m.body, new RegExp(`${config.appUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/p/[a-f0-9]{32}`), 'a hashed customer link in the body');
  assert.doesNotMatch(m.body, /\$/, 'no amount in the email');
  const conv = await one('SELECT * FROM crm_conversations WHERE id=?', [m.conversation_id]);
  assert.equal(conv.channel, 'email'); assert.equal(Number(conv.contact_id), Number(p.contact_id)); assert.equal(Number(conv.last_message_id), Number(m.id));
  const sends = await proposals.listSends(a.scope, made.id);
  assert.deepEqual(sends.map(s => [s.channel, s.destination, s.status]), [['email', 'dana@example.com', 'queued']]);
  assert.ok((await q("SELECT id FROM jobs WHERE type=? AND workspace_id=?", [docEmail.DOC_EMAIL_JOB, a.workspaceId])).length >= 1, 'the email job is queued after commit');
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND kind='proposal' ORDER BY id", [f.job.id]);
  assert.ok(log.some(l => l.said === 'Proposal P-0001 emailed to dana@example.com'));
  // a second send is another row, never a 409; the status does not move backwards
  const again = await a.must('proposal', { action: 'send-email', id: made.id });
  assert.equal(again.made_ready, false); assert.equal((await proposals.listSends(a.scope, made.id)).length, 2);
  // the page: buttons, the destination, the timeline with both sends
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /Send by email to dana@example\.com/); assert.match(html, /Ready to share/); assert.match(html, /Email to dana@example\.com/); assert.match(html, /Viewed by the customer \(not yet\)/);
  assert.doesNotMatch(html, /mailto:/);
  // no email on the job: the missing piece is named, the button is disabled
  const b = await tenant('owner-b@example.com'); const g = await seedRoofr(b);
  await q("UPDATE crm_contacts SET email='' WHERE workspace_id=? AND email='dana@example.com'", [b.workspaceId]);
  const made2 = await draft(b, g);
  await docEmail.setOutboundEmail(b.scope, '1');
  const miss = await b.act('proposal', { action: 'send-email', id: made2.id, revision: 1 });
  assert.equal(miss.statusCode, 400); assert.match(miss.json().error, /no email address/i); assert.match(miss.json().error, /Job page/);
  const html2 = (await b.b.get(`/field/proposal?project=${b.projectId}&id=${made2.id}`)).body;
  assert.match(html2, /no email address on file/i);
});

test('send by text: a customer without a mobile number is named (400); with one, texting is refused while NOT CONFIGURED (409 naming what is missing, never PENDING-MARCOS); a saved Twilio connection configures it even with the flag off, and the flag alone configures it too - either way a draft text is in the thread through the phone send gate', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  const noPhone = await a.act('proposal', { action: 'send-text', id: made.id, revision: 1 });
  assert.equal(noPhone.statusCode, 400); assert.match(noPhone.json().error, /no mobile number/i);
  await q('UPDATE crm_contacts SET phone=? WHERE workspace_id=? AND email=?', ['(859) 555-0100', a.workspaceId, 'dana@example.com']);
  const was = config.crm.twilioEnabled;
  try {
    config.crm.twilioEnabled = false;
    const off = await a.act('proposal', { action: 'send-text', id: made.id, revision: 1 });
    assert.equal(off.statusCode, 409); assert.match(off.json().error, /not configured/i); assert.match(off.json().error, /Twilio/); assert.match(off.json().error, /Settings > Phone/);
    assert.match(off.json().error, /workspace texting switch .*Phone > Switches/);
    assert.match(off.json().error, /active texting-capable number/);
    assert.match(off.json().error, /Send by email or copy the link/);
    assert.doesNotMatch(off.json().error, /PENDING-MARCOS/);
    assert.equal((await proposals.readProposal(a.scope, made.id)).status, 'draft');
    const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
    assert.match(html, /Texting is not configured/);
    // a saved Twilio connection configures texting on its own: the send now drafts through the phone gate
    const { saveProjectConnection } = await import('../src/connections.js');
    await saveProjectConnection(a.workspaceId, a.projectId, 'twilio', { account_sid: 'AC00000000000000000000000000000000', auth_token: 'test-token' });
    const viaConn = await a.must('proposal', { action: 'send-text', id: made.id, revision: 1 });
    assert.equal(viaConn.channel, 'sms'); assert.equal(viaConn.to, '+18595550100'); assert.equal(viaConn.made_ready, true);
    const mc = await one('SELECT * FROM crm_messages WHERE id=?', [viaConn.message_id]);
    assert.equal(mc.channel, 'sms'); assert.match(mc.body, /^Dana, your proposal P-0001/); assert.match(mc.body, /\/p\/[a-f0-9]{32}$/);
    assert.ok(['blocked', 'queued', 'failed'].includes(mc.status), `the phone send gate decides: ${mc.status}`);
    assert.notEqual(mc.status, 'sent', 'an unconfigured provider is never shown as sent');
    config.crm.twilioEnabled = true;
    const r = await a.must('proposal', { action: 'send-text', id: made.id, revision: 1 });
    assert.equal(r.channel, 'sms'); assert.equal(r.to, '+18595550100'); assert.equal(r.made_ready, false);
    const m = await one('SELECT * FROM crm_messages WHERE id=?', [r.message_id]);
    assert.equal(m.channel, 'sms'); assert.equal(m.destination, '+18595550100'); assert.match(m.body, /^Dana, your proposal P-0001/); assert.match(m.body, /\/p\/[a-f0-9]{32}$/);
    assert.ok(['blocked', 'queued', 'failed'].includes(m.status), `the phone send gate decides: ${m.status}`);
    const p = await proposals.readProposal(a.scope, made.id);
    assert.ok(p.texted_at); assert.equal(p.status, 'sent');
    assert.deepEqual((await proposals.listSends(a.scope, made.id)).map(s => s.channel), ['sms', 'sms']);
  } finally { config.crm.twilioEnabled = was; }
});

test('timeline: draft → sent → viewed → signed with timestamps; a signed proposal is not sent again (409); a declined one neither', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const made = await draft(a, f);
  let ed = await a.read('proposal', `&id=${made.id}`);
  assert.deepEqual(ed.extra.timeline.map(t => [t.state, t.done]), [['draft', true], ['sent', false], ['viewed', false], ['signed', false]]);
  await docEmail.setOutboundEmail(a.scope, '1');
  const r = await a.must('proposal', { action: 'send-email', id: made.id, revision: 1 });
  ed = await a.read('proposal', `&id=${made.id}`);
  assert.deepEqual(ed.extra.timeline.map(t => [t.state, t.done, !!t.at]), [['draft', true, true], ['sent', true, true], ['viewed', false, false], ['signed', false, false]]);
  assert.equal(ed.extra.timeline[1].sends.length, 1); assert.equal(ed.extra.timeline[1].sends[0].status, 'queued');
  const p = await proposals.readProposal(a.scope, made.id);
  const link = (await one('SELECT body FROM crm_messages WHERE id=?', [r.message_id])).body.match(/\/p\/([a-f0-9]{32})/)[1];
  const v = createBrowser(app);
  assert.equal((await v.get(`/p/${link}?format=json`)).statusCode, 200, 'the emailed link opens the proposal');
  ed = await a.read('proposal', `&id=${made.id}`);
  assert.deepEqual(ed.extra.timeline.map(t => [t.state, t.done]), [['draft', true], ['sent', true], ['viewed', true], ['signed', false]]);
  assert.equal((await v.post(`/p/${link}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: p.pdf_sha256 })).statusCode, 200);
  ed = await a.read('proposal', `&id=${made.id}`);
  assert.deepEqual(ed.extra.timeline.map(t => [t.state, t.done, !!t.at]), [['draft', true, true], ['sent', true, true], ['viewed', true, true], ['signed', true, true]]);
  const after = await a.act('proposal', { action: 'send-email', id: made.id });
  assert.equal(after.statusCode, 409); assert.match(after.json().error, /signed/);
  const html = (await a.b.get(`/field/proposal?project=${a.projectId}&id=${made.id}`)).body;
  assert.match(html, /This proposal is signed; it is not sent again/);
  // declined: final too
  const made2 = await draft(a, f);
  const r2 = await a.must('proposal', { action: 'send-email', id: made2.id, revision: 1 });
  const link2 = (await one('SELECT body FROM crm_messages WHERE id=?', [r2.message_id])).body.match(/\/p\/([a-f0-9]{32})/)[1];
  assert.equal((await createBrowser(app).post(`/p/${link2}/decline?format=json`, { reason: 'Going another way' })).statusCode, 200);
  assert.equal((await a.act('proposal', { action: 'send-email', id: made2.id })).statusCode, 409);
  ed = await a.read('proposal', `&id=${made2.id}`);
  assert.deepEqual(ed.extra.timeline.at(-1).state, 'declined'); assert.equal(ed.extra.timeline.at(-1).done, true);
});
