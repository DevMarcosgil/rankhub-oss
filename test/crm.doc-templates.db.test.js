// test/crm.doc-templates.db.test.js - Roofr L5 RX-w5-33 against the database: the Proposal email is the editable "Document emails" template
// with a View Proposal button; owner/admin edit it on /crm/email-system?tab=documents; Reset to default restores the built-in wording;
// another workspace is untouched; the send path is the same guarded one (switch, consent, queued job). Needs TEST_DATABASE_URL (MariaDB).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-doc-tpl-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const proposals = await import('../src/field/proposals.js');
const docEmail = await import('../src/crm/doc-email.js');
const dt = await import('../src/crm/doc-templates.js');
let app; let savedAppUrl;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); savedAppUrl = config.appUrl; config.appUrl = 'https://rank.example.test'; });
const restore = () => { config.appUrl = savedAppUrl; };

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const crm = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const fld = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  return {
    workspaceId, userId, projectId, b, scope: { workspaceId, projectId, userId },
    read: async (tool, extra = '') => { const r = await b.get(crm(tool, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); },
    act: (tool, payload) => b.post(crm(tool), payload),
    must: async (tool, payload) => { const r = await b.post(crm(tool), payload); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; },
    fmust: async (tool, payload) => { const r = await b.post(fld(tool), payload); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; },
  };
}
async function tenant(name) {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${name}${seq}@example.com`, password: 'longenough123', workspaceName: `WS ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `dt-${seq}.example`]);
  return member({ workspaceId, userId, projectId: Number(p.insertId) });
}
async function plainMember(t) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, 'Riley Rep', hashPassword('longenough123'), 'member']);
  return member({ workspaceId: t.workspaceId, userId: Number(r.insertId), projectId: t.projectId });
}
async function sendProposalEmail(a, f) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  await docEmail.setOutboundEmail(a.scope, '1');
  const r = await a.fmust('proposal', { action: 'send-email', id: made.id, revision: 1 });
  return one('SELECT * FROM crm_messages WHERE id=?', [r.message_id]);
}
// seedRoofr posts to /field/<tool> through must(): hand it a field-shaped copy, keep the CRM helpers on the tenant itself.
const seed = (t) => seedRoofr({ ...t, must: t.fmust });
const linkOf = (text) => /(https:\/\/rank\.example\.test\/p\/[a-f0-9]{32})/.exec(text)?.[1];

test('with no customisation the proposal email is the built-in template: today\'s subject, a View Proposal button in the HTML, the same link as text', async () => {
  try {
    const a = await tenant('owner'); const f = await seed(a);
    const m = await sendProposalEmail(a, f);
    assert.equal(m.subject, 'Proposal P-0001'); assert.match(m.body, /^Hello Dana,\n\nYour proposal P-0001 is ready\./);
    const link = linkOf(m.body); assert.ok(link, 'a customer link in the text');
    assert.ok(m.body.includes(`View Proposal:\n${link}`));
    assert.ok(m.body_html.includes(`<a href="${link}"`) && m.body_html.includes('>View Proposal</a>'), 'the button points at the same document link');
    assert.equal(m.status, 'queued');
  } finally { restore(); }
});

test('the queued message reaches the mail sender with the HTML copy, still behind the switch', async () => {
  try {
    const a = await tenant('owner'); const f = await seed(a);
    const m = await sendProposalEmail(a, f);
    const seen = [];
    const r = await docEmail.sendQueued(Number(m.id), { send: async (x) => { seen.push(x); return { sent: true }; } });
    assert.equal(r.sent, true);
    assert.equal(seen.length, 1); assert.equal(seen[0].to, 'dana@example.com'); assert.match(seen[0].html, /data-cta/); assert.match(seen[0].text, /View Proposal:/);
    // plain-text messages keep their old shape: no html key at all
    const plain = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,'email','outbound','x@example.com','S','B','queued')", [a.workspaceId, a.projectId, m.conversation_id]);
    const seen2 = []; await docEmail.sendQueued(Number(plain.insertId), { send: async (x) => { seen2.push(x); return { sent: true }; } });
    assert.deepEqual(Object.keys(seen2[0]).sort(), ['subject', 'text', 'to']);
    // switch off after queueing: blocked, not sent
    const again = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, body_html, status) VALUES (?,?,?,'email','outbound','x@example.com','S','B','<p>B</p>','queued')", [a.workspaceId, a.projectId, m.conversation_id]);
    await docEmail.setOutboundEmail(a.scope, '0');
    const seen3 = []; const blocked = await docEmail.sendQueued(Number(again.insertId), { send: async (x) => { seen3.push(x); return { sent: true }; } });
    assert.equal(blocked.blocked, true); assert.equal(seen3.length, 0);
  } finally { restore(); }
});

test('an owner rewords the proposal email, the next send uses it, Reset to default restores the built-in wording', async () => {
  try {
    const a = await tenant('owner'); const f = await seed(a);
    const list = (await a.read('email-system', '&tab=documents')).extra.docs;
    assert.deepEqual(list.map(e => [e.key, e.button, e.customised]), [['doc_proposal', 'View Proposal', false], ['doc_change_order', 'View Change Order', false], ['doc_pdf_signer', 'View and Sign', false]]);
    await a.must('email-system', { action: 'save-doc-template', key: 'doc_proposal', subject: 'Your roof proposal {{number}}', body: 'Hi {{customer_name}}, your proposal is here:\n\n{{button}}\n\nThanks, {{business}}' });
    assert.equal((await a.read('email-system', '&tab=documents')).extra.docs[0].customised, true);
    const m = await sendProposalEmail(a, f);
    assert.equal(m.subject, 'Your roof proposal P-0001'); assert.match(m.body, /^Hi Dana, your proposal is here:\n\nView Proposal:\nhttps:\/\/rank\.example\.test\/p\//);
    assert.match(m.body_html, /Hi Dana, your proposal is here:/); assert.match(m.body_html, /View Proposal<\/a>/);
    await a.must('email-system', { action: 'reset-doc-template', key: 'doc_proposal' });
    assert.equal((await a.read('email-system', '&tab=documents')).extra.docs[0].customised, false);
    assert.equal(await one("SELECT 1 AS x FROM crm_system_templates WHERE workspace_id=? AND tmpl_key='doc_proposal'", [a.workspaceId]), null);
    const again = await a.fmust('proposal', { action: 'send-email', id: (await one('SELECT id FROM field_proposals WHERE workspace_id=?', [a.workspaceId])).id });
    const m2 = await one('SELECT subject, body FROM crm_messages WHERE id=?', [again.message_id]);
    assert.equal(m2.subject, 'Proposal P-0001'); assert.match(m2.body, /^Hello Dana,\n\nYour proposal P-0001 is ready\./);
  } finally { restore(); }
});

test('change order and PDF Signer wording save, preview with the button, and reset; nothing is sent from the settings page', async () => {
  try {
    const a = await tenant('owner');
    await docEmail.setOutboundEmail(a.scope, '1');
    await a.must('email-system', { action: 'save-doc-template', key: 'doc_change_order', subject: 'Change {{number}}', body: 'Hi {{customer_name}}, please look: {{button}}' });
    await a.must('email-system', { action: 'save-doc-template', key: 'doc_pdf_signer', subject: 'Sign {{document_name}}', body: 'Hi {{customer_name}}, please sign: {{button}}' });
    const pv = await a.read('email-system', `&tab=documents&action=preview&key=doc_pdf_signer&subject=${encodeURIComponent('Sign {{document_name}}')}&body=${encodeURIComponent('Hi {{customer_name}}, sign: {{button}}')}`);
    assert.equal(pv.extra.preview.subject, 'Sign Work authorization'); assert.match(pv.extra.preview.text, /View and Sign:\nhttps:\/\/example\.com\//); assert.match(pv.extra.preview.html, />View and Sign<\/a>/);
    const bad = await a.read('email-system', `&tab=documents&action=preview&key=doc_pdf_signer&subject=x&body=${encodeURIComponent('no button here at all')}`).catch(() => null);
    assert.equal(bad, null, 'a preview without {{button}} is refused (400)');
    assert.equal((await q("SELECT id FROM crm_messages WHERE workspace_id=?", [a.workspaceId])).length, 0, 'no message was made');
    assert.equal((await q("SELECT id FROM jobs WHERE type=? AND workspace_id=?", [docEmail.DOC_EMAIL_JOB, a.workspaceId])).length, 0, 'no email job was queued');
    await a.must('email-system', { action: 'reset-doc-template', key: 'doc_change_order' });
    await a.must('email-system', { action: 'reset-doc-template', key: 'doc_pdf_signer' });
    assert.equal((await q('SELECT tmpl_key FROM crm_system_templates WHERE workspace_id=?', [a.workspaceId])).length, 0);
  } finally { restore(); }
});

test('permissions: a member cannot save or reset; a bad template is a 400; a sign-in system email key is not a document email and the other way round', async () => {
  try {
    const a = await tenant('owner'); const rep = await plainMember(a);
    const body = { key: 'doc_proposal', subject: 'S {{number}}', body: 'Hello {{customer_name}} {{button}}' };
    assert.equal((await rep.act('email-system', { action: 'save-doc-template', ...body })).statusCode, 403);
    assert.equal((await rep.act('email-system', { action: 'reset-doc-template', key: 'doc_proposal' })).statusCode, 403);
    assert.equal((await q('SELECT 1 FROM crm_system_templates WHERE workspace_id=?', [a.workspaceId])).length, 0);
    assert.equal((await a.act('email-system', { action: 'save-doc-template', ...body, body: 'no button in this one' })).statusCode, 400);
    assert.equal((await a.act('email-system', { action: 'save-doc-template', ...body, body: 'Open https://evil.example {{button}} now' })).statusCode, 400);
    assert.equal((await a.act('email-system', { action: 'save-doc-template', ...body, body: '<b>Hello</b> {{button}} there' })).statusCode, 400);
    assert.equal((await a.act('email-system', { action: 'save-doc-template', ...body, key: 'password_reset' })).statusCode, 404);
    assert.equal((await a.act('email-system', { action: 'save-system-email', key: 'doc_proposal', subject: 's', body: 'Open {{link}} please now.' })).statusCode, 404);
    assert.equal((await q('SELECT 1 FROM crm_system_templates WHERE workspace_id=?', [a.workspaceId])).length, 0, 'nothing was saved by a refused request');
    // the sign-in list is unchanged
    assert.deepEqual((await a.read('email-system')).extra.system.editable.map(e => e.key), ['password_reset', 'email_verify', 'invitation', 'email_change_code']);
  } finally { restore(); }
});

test('tenant isolation: one workspace\'s wording never reaches another, and reset only touches its own row', async () => {
  try {
    const a = await tenant('a'); const b = await tenant('b'); const fb = await seed(b);
    await a.must('email-system', { action: 'save-doc-template', key: 'doc_proposal', subject: 'A only {{number}}', body: 'A wording {{customer_name}} {{button}}' });
    await b.must('email-system', { action: 'save-doc-template', key: 'doc_proposal', subject: 'B only {{number}}', body: 'B wording {{customer_name}} {{button}}' });
    assert.equal((await a.read('email-system', '&tab=documents')).extra.docs[0].subject, 'A only {{number}}');
    assert.equal((await b.read('email-system', '&tab=documents')).extra.docs[0].subject, 'B only {{number}}');
    assert.equal((await dt.composeFromTemplate(a.workspaceId, 'doc_proposal', { customer_name: 'Dana', number: 'P-1' }, 'https://x.example/p/1')).subject, 'A only P-1');
    await a.must('email-system', { action: 'reset-doc-template', key: 'doc_proposal' });
    assert.equal((await b.read('email-system', '&tab=documents')).extra.docs[0].customised, true, 'B keeps its own wording');
    const m = await sendProposalEmail(b, fb);
    assert.equal(m.subject, 'B only P-0001');
    assert.equal((await dt.composeFromTemplate(a.workspaceId, 'doc_proposal', { customer_name: 'Dana', number: 'P-1', business: 'Roof Co' }, 'https://x.example/p/1')).subject, 'Proposal P-1 from Roof Co', 'A is back to the built-in wording');
  } finally { restore(); }
});

test('a customer name with markup is escaped in the stored HTML of a real proposal email, and the text keeps the characters', async () => {
  try {
    const a = await tenant('owner'); const f = await seed(a);
    await q('UPDATE crm_contacts SET name=? WHERE workspace_id=? AND email=?', ['<i>Dana</i> Ross', a.workspaceId, 'dana@example.com']);
    const m = await sendProposalEmail(a, f);
    assert.ok(m.body_html, 'html stored');
    assert.ok(!m.body_html.includes('<i>'), 'no injected element');
    assert.match(m.body_html, /&lt;i&gt;Dana&lt;\/i&gt;/);
    assert.match(m.body, /^Hello <i>Dana<\/i>,/, 'the text keeps the characters');
    assert.equal((m.body_html.match(/<a /g) || []).length, 1, 'one link: the button');
  } finally { restore(); }
});
