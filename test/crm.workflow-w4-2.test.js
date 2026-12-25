// GHL parity W4.2 against the test database (CI): round-robin assignment, a task with no contact, finding a custom-object record, the internal
// comment with @mentions, the affiliate lead and manual sale steps, the WhatsApp window check, another opportunity, the team notification and the
// flagged Send Email. Invented data only; nothing is sent. Every read and write is also tried from a second workspace.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const aff = await import('../src/crm/affiliates.js');
const { setOutboundEmail } = await import('../src/crm/doc-email.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.crm.workflowEmailSend = false; (await import('../src/crm/email-out.js')).setTransport(null); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId };
  const user = async (name, role = 'member') => Number((await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${name.toLowerCase().replace(/\W/g, '.')}.${workspaceId}@example.com`, hashPassword('longenough123'), name, role])).insertId);
  const contact = (name, email2, extra = {}) => tx((db) => createContact(db, scope, { name, email: email2, ...extra }));
  const run = (extra = {}) => ({ id: 1, seq: 0, workspace_id: workspaceId, project_id: projectId, workflow_id: 5, contact_id: null, company_id: null, record_id: null, context: '{}', ...extra });
  // Runs one step the way the engine does: inside a transaction.
  const go = (r, type, config2, { dry = false, id = 's1' } = {}) => tx((db) => wf.executeStep(db, scope, r, { id, type, config: config2 }, { steps: [{ id, type, config: config2 }, { id: 'y' }, { id: 'n' }] }, { dry }));
  return { workspaceId, projectId, userId, scope, user, contact, run, go };
}
const count = async (sql, args = []) => Number((await one(sql, args)).n);

test('round robin: each run takes the next person, wraps round, skips people who left, and a test run does not move the turn', async () => {
  const a = await tenant('w42-rr@example.com'); const b = await tenant('w42-rr-b@example.com');
  const u1 = await a.user('Ann Lee'); const u2 = await a.user('Bo Park'); const u3 = await a.user('Cy Day');
  const outsider = await b.user('Dee Fox');
  const c = await a.contact('Pat Doe', 'pat.doe@example.com');
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [a.workspaceId, a.projectId, c.id]);
  const cfg = { mode: 'round_robin', user_ids: `${u1}|${u2}|${u3}|${outsider}` };
  const assigned = async () => Number((await one('SELECT assigned_to FROM crm_conversations WHERE id=?', [conv.insertId])).assigned_to);
  let r = await a.go(a.run({ contact_id: c.id }), 'assign_to_user', cfg, { dry: true });
  assert.equal(r.outcome, 'ok'); assert.match(r.detail, new RegExp(`user ${u1}`));
  assert.equal(await count('SELECT COUNT(*) n FROM crm_workflow_rotation WHERE workspace_id=?', [a.workspaceId]), 0, 'a test run writes nothing');
  for (const want of [u1, u2, u3, u1, u2]) {
    r = await a.go(a.run({ contact_id: c.id }), 'assign_to_user', cfg);
    assert.equal(r.outcome, 'ok', r.detail); assert.equal(await assigned(), want);
  }
  // a person from another workspace never takes a turn
  await a.go(a.run({ contact_id: c.id }), 'assign_to_user', { mode: 'round_robin', user_ids: String(outsider) }).then((x) => assert.equal(x.outcome, 'skipped'));
  // someone deactivated drops out of the rotation
  await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [u3]);
  r = await a.go(a.run({ contact_id: c.id }), 'assign_to_user', cfg); assert.equal(await assigned(), u1, 'after u2 the next live person is u1');
  // one pointer per workflow step and workspace
  assert.equal(await count('SELECT COUNT(*) n FROM crm_workflow_rotation WHERE workspace_id=?', [b.workspaceId]), 0);
  // fixed mode still works as before
  r = await a.go(a.run({ contact_id: c.id }), 'assign_to_user', { user_id: String(u2) }); assert.equal(await assigned(), u2);
});

test('add task with no contact on the run makes a team task; with a contact it is unchanged', async () => {
  const a = await tenant('w42-task@example.com');
  const r = await a.go(a.run(), 'add_task', { title: 'Order dumpsters', due_in_days: '3' });
  assert.equal(r.outcome, 'ok', r.detail);
  const t = await one('SELECT * FROM crm_tasks WHERE workspace_id=? AND title=?', [a.workspaceId, 'Order dumpsters']);
  assert.equal(t.contact_id, null); assert.equal(Number(t.project_id), a.projectId);
  const c = await a.contact('Pat Doe', 'pat.doe@example.com');
  await a.go(a.run({ contact_id: c.id }), 'add_task', { title: 'Call Pat' });
  assert.equal(Number((await one('SELECT contact_id FROM crm_tasks WHERE title=?', ['Call Pat'])).contact_id), Number(c.id));
  await a.go(a.run(), 'add_task', { title: 'Dry' }, { dry: true });
  assert.equal(await count("SELECT COUNT(*) n FROM crm_tasks WHERE title='Dry'"), 0);
});

test('find a custom-object record by name or field, in this project only', async () => {
  const a = await tenant('w42-find@example.com'); const b = await tenant('w42-find-b@example.com');
  const mk = async (t, key, name) => {
    const ty = await q("INSERT INTO crm_object_types (workspace_id, project_id, object_key, singular, plural) VALUES (?,?,?,'Property','Properties')", [t.workspaceId, t.projectId, key]);
    const rec = await q('INSERT INTO crm_object_records (workspace_id, project_id, type_id, name) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, ty.insertId, name]);
    return { typeId: ty.insertId, recordId: rec.insertId };
  };
  const pa = await mk(a, 'property', '12 Oak Lane'); const pb = await mk(b, 'property', '12 Oak Lane');
  const fld = await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,?,?,?,'text')", [a.workspaceId, a.projectId, `o${pa.typeId}`, 'parcel', 'Parcel']);
  await q('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?)', [fld.insertId, pa.recordId, a.workspaceId, a.projectId, 'P-100']);
  const base = { by: 'custom_record', record_type: 'property', out: 'rec' };
  let r = await a.go(a.run(), 'find_custom_object_record_find_company', { ...base, value: '12 oak lane', switch: 'yes' });
  assert.equal(r.outcome, 'ok', r.detail); assert.equal(r.setRecord, Number(pa.recordId)); assert.equal(r.vars.rec, Number(pa.recordId));
  r = await a.go(a.run(), 'find_custom_object_record_find_company', { ...base, value: 'p-100', record_field: 'parcel' });
  assert.equal(r.outcome, 'ok'); assert.equal(r.setRecord, undefined, 'only moves the run when asked to');
  r = await a.go(a.run(), 'find_custom_object_record_find_company', { ...base, value: 'nope' });
  assert.equal(r.outcome, 'skipped');
  r = await a.go(a.run(), 'find_custom_object_record_find_company', { ...base, value: 'nope', if_missing: 'end' });
  assert.equal(r.outcome, 'end');
  // the other workspace's record of the same name and type key is never returned
  r = await b.go(b.run(), 'find_custom_object_record_find_company', { ...base, value: '12 Oak Lane', switch: 'yes' });
  assert.equal(r.setRecord, Number(pb.recordId)); assert.notEqual(r.setRecord, Number(pa.recordId));
  r = await b.go(b.run(), 'find_custom_object_record_find_company', { ...base, value: 'P-100', record_field: 'parcel' });
  assert.equal(r.outcome, 'skipped', 'a field value from another workspace is not found');
});

test('internal comment: lands on the contact conversation as a note, mentions a teammate, never sends, stays in its workspace', async () => {
  const a = await tenant('w42-comment@example.com'); const b = await tenant('w42-comment-b@example.com');
  const u = await a.user('Ann Lee'); await b.user('Ann Lee');
  const c = await a.contact('Pat Doe', 'pat.doe@example.com');
  let r = await a.go(a.run({ contact_id: c.id }), 'add_internal_comment', { body: 'Pat wants a callback, @Ann Lee please take it', channel: 'any' });
  assert.equal(r.outcome, 'ok', r.detail);
  const m = await one("SELECT * FROM crm_messages WHERE workspace_id=? AND direction='note'", [a.workspaceId]);
  assert.match(m.body, /callback/); assert.equal(m.status, 'note');
  assert.equal(await count("SELECT COUNT(*) n FROM crm_message_mentions WHERE workspace_id=? AND user_id=? AND message_id=?", [a.workspaceId, u, m.id]), 1);
  assert.equal(await count("SELECT COUNT(*) n FROM crm_notifications WHERE workspace_id=? AND user_id=? AND kind='mention'", [a.workspaceId, u]), 1);
  assert.equal(await count("SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=? AND direction='outbound'", [a.workspaceId]), 0, 'nothing goes to the customer');
  assert.equal(await count('SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=?', [b.workspaceId]), 0);
  assert.equal(await count('SELECT COUNT(*) n FROM crm_notifications WHERE workspace_id=?', [b.workspaceId]), 0, 'the same name in another workspace is not notified');
  await a.go(a.run({ contact_id: c.id }), 'add_internal_comment', { body: 'second', channel: 'email' });
  assert.equal(await count("SELECT COUNT(*) n FROM crm_conversations WHERE workspace_id=? AND contact_id=?", [a.workspaceId, c.id]), 2, 'a conversation on the asked channel is made when none exists');
  await a.go(a.run({ contact_id: c.id }), 'add_internal_comment', { body: 'dry' }, { dry: true });
  assert.equal(await count("SELECT COUNT(*) n FROM crm_messages WHERE body='dry'"), 0);
  assert.equal((await a.go(a.run({ contact_id: c.id }), 'add_internal_comment', { body: '   ' })).outcome, 'skipped');
});

test('affiliate lead and manual sale: credited to the named affiliate, one referrer per contact, a sale is recorded once, other workspaces are untouched', async () => {
  const a = await tenant('w42-aff@example.com'); const b = await tenant('w42-aff-b@example.com');
  const camp = await aff.saveCampaign(a.scope, { name: 'Referral 10', event: 'sale', commission_kind: 'percent', percent: '10' });
  const campB = await aff.saveCampaign(b.scope, { name: 'Referral 10', event: 'sale', commission_kind: 'percent', percent: '10' });
  const partner = await a.contact('Ivy Partner', 'ivy@example.com'); const lead = await a.contact('Lou Lead', 'lou@example.com');
  const { affiliate } = await tx((db) => aff.ensureAffiliate(db, a.scope, partner.id));
  await tx((db) => aff.setEnrollmentTx(db, a.scope, affiliate, { id: camp.id }, 'add'));
  const partnerB = await b.contact('Ivy Partner', 'ivy@example.com'); const leadB = await b.contact('Lou Lead', 'lou@example.com');
  const { affiliate: affB } = await tx((db) => aff.ensureAffiliate(db, b.scope, partnerB.id));
  await tx((db) => aff.setEnrollmentTx(db, b.scope, affB, { id: campB.id }, 'add'));
  // lead
  let r = await a.go(a.run({ contact_id: lead.id }), 'add_affiliate_lead', { affiliate: affiliate.code, campaign_id: String(camp.id) });
  assert.equal(r.outcome, 'ok', r.detail);
  assert.equal(await count('SELECT COUNT(*) n FROM crm_aff_referrals WHERE workspace_id=? AND contact_id=? AND affiliate_id=?', [a.workspaceId, lead.id, affiliate.id]), 1);
  r = await a.go(a.run({ contact_id: lead.id }), 'add_affiliate_lead', { affiliate: affiliate.code });
  assert.equal(r.outcome, 'skipped', 'a contact has one referring affiliate');
  r = await a.go(a.run({ contact_id: partner.id }), 'add_affiliate_lead', { affiliate: affiliate.code });
  assert.equal(r.outcome, 'skipped', 'an affiliate cannot refer themselves');
  const lead2 = await a.contact('Mo Lead', 'mo@example.com');
  r = await a.go(a.run({ contact_id: lead2.id }), 'add_affiliate_lead', { affiliate: affB.code });
  assert.equal(r.outcome, 'skipped', 'an affiliate code of another workspace means nothing here');
  r = await a.go(a.run({ contact_id: leadB.id }), 'add_affiliate_lead', { affiliate: affiliate.code });
  assert.equal(r.outcome, 'failed', 'a contact of another workspace is not found by the engine (its convention for a missing contact)');
  r = await b.go(b.run({ contact_id: leadB.id }), 'add_affiliate_lead', { affiliate: String(affiliate.id) });
  assert.equal(r.outcome, 'skipped', 'an affiliate number of another workspace means nothing here');
  assert.equal(await count('SELECT COUNT(*) n FROM crm_aff_referrals WHERE workspace_id=?', [b.workspaceId]), 0);
  // sale: 10 percent of $1,200.50 = $120.05
  r = await a.go(a.run({ contact_id: lead.id }), 'add_affiliate_manual_sale', { campaign_id: String(camp.id), amount: '1200.50' });
  assert.equal(r.outcome, 'ok', r.detail);
  const m = await one('SELECT * FROM crm_aff_commissions WHERE workspace_id=?', [a.workspaceId]);
  assert.equal(Number(m.base_cents), 120050); assert.equal(Number(m.amount_cents), 12005); assert.equal(m.status, 'pending'); assert.equal(m.kind, 'sale');
  r = await a.go(a.run({ contact_id: lead.id }), 'add_affiliate_manual_sale', { campaign_id: String(camp.id), amount: '1200.50' });
  assert.equal(r.outcome, 'skipped', 'the same run and step records the sale once');
  r = await a.go(a.run({ contact_id: lead.id }), 'add_affiliate_manual_sale', { campaign_id: String(camp.id), amount: 'lots' });
  assert.equal(r.outcome, 'skipped');
  r = await a.go(a.run({ contact_id: lead.id }), 'add_affiliate_manual_sale', { campaign_id: String(campB.id), amount: '10' });
  assert.equal(r.outcome, 'skipped', 'a campaign of another workspace is not found');
  r = await a.go(a.run({ contact_id: partner.id }), 'add_affiliate_manual_sale', { campaign_id: String(camp.id), amount: '10' });
  assert.equal(r.outcome, 'skipped', 'no named affiliate and no referrer');
  assert.equal(await count('SELECT COUNT(*) n FROM crm_aff_commissions WHERE workspace_id=?', [b.workspaceId]), 0);
  r = await a.go(a.run({ contact_id: lead.id, seq: 1 }), 'add_affiliate_manual_sale', { campaign_id: String(camp.id), amount: '5', affiliate: affiliate.code }, { dry: true });
  assert.equal(r.outcome, 'ok'); assert.equal(await count('SELECT COUNT(*) n FROM crm_aff_commissions WHERE workspace_id=?', [a.workspaceId]), 1, 'a test run writes nothing');
});

test('WhatsApp window check branches on the last inbound WhatsApp message within 24 hours', async () => {
  const a = await tenant('w42-wa@example.com'); const b = await tenant('w42-wa-b@example.com');
  const c = await a.contact('Pat Doe', 'pat.doe@example.com');
  const cfg = { then: 'y', else: 'n' };
  let r = await a.go(a.run({ contact_id: c.id }), 'whatsapp_window_check', cfg);
  assert.equal(r.outcome, 'branch'); assert.equal(r.next, 'n'); assert.match(r.detail, /closed/);
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'whatsapp')", [a.workspaceId, a.projectId, c.id]);
  const msg = (at) => q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status, created_at) VALUES (?,?,?,'whatsapp','inbound','hi','received',?)", [a.workspaceId, a.projectId, conv.insertId, at]);
  await msg(new Date(Date.now() - 30 * 3600000));
  r = await a.go(a.run({ contact_id: c.id }), 'whatsapp_window_check', cfg); assert.equal(r.next, 'n', 'thirty hours ago is closed');
  await msg(new Date(Date.now() - 2 * 3600000));
  r = await a.go(a.run({ contact_id: c.id }), 'whatsapp_window_check', cfg); assert.equal(r.next, 'y'); assert.match(r.detail, /open/);
  // another workspace's identical contact id has no window
  const cb = await b.contact('Pat Doe', 'pat.doe@example.com');
  r = await b.go(b.run({ contact_id: cb.id }), 'whatsapp_window_check', cfg); assert.equal(r.next, 'n');
  const sms = await a.contact('Sam Roe', 'sam@example.com');
  const sc = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [a.workspaceId, a.projectId, sms.id]);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status) VALUES (?,?,?,'sms','inbound','hi','received')", [a.workspaceId, a.projectId, sc.insertId]);
  r = await a.go(a.run({ contact_id: sms.id }), 'whatsapp_window_check', cfg); assert.equal(r.next, 'n', 'a text message does not open the WhatsApp window');
});

test('opportunity step: create_another opens a second deal, the default still moves the first', async () => {
  const a = await tenant('w42-opp@example.com');
  const c = await a.contact('Pat Doe', 'pat.doe@example.com');
  const pl = await q("INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,'Sales')", [a.workspaceId, a.projectId]);
  const s1 = await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position) VALUES (?,?,'New',0)", [a.workspaceId, pl.insertId]);
  const deals = () => count('SELECT COUNT(*) n FROM crm_opportunities WHERE workspace_id=? AND contact_id=? AND archived_at IS NULL', [a.workspaceId, c.id]);
  const base = { stage_id: String(s1.insertId), title: 'Roof' };
  await a.go(a.run({ contact_id: c.id }), 'create_update_opportunity', base);
  await a.go(a.run({ contact_id: c.id }), 'create_update_opportunity', base);
  assert.equal(await deals(), 1, 'the default reuses the open deal');
  await a.go(a.run({ contact_id: c.id }), 'create_update_opportunity', { ...base, allow_multiple: 'create_another' });
  assert.equal(await deals(), 2);
});

test('internal notification: a chosen group, an email copy to the team only when asked, and a link the notification opens', async () => {
  const a = await tenant('w42-notify@example.com'); const b = await tenant('w42-notify-b@example.com');
  const u2 = await a.user('Bo Park'); await b.user('Zed Out');
  const c = await a.contact('Pat Doe', 'pat.doe@example.com');
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel, assigned_to) VALUES (?,?,?,'sms',?)", [a.workspaceId, a.projectId, c.id, u2]);
  const n = (where, args) => count(`SELECT COUNT(*) n FROM crm_notifications WHERE kind='workflow_notification' AND ${where}`, args);
  let r = await a.go(a.run({ contact_id: c.id }), 'internal_notification', { message: 'Hot lead', who: 'everyone', open: 'conversation' });
  assert.equal(r.outcome, 'ok', r.detail);
  assert.equal(await n('workspace_id=?', [a.workspaceId]), 2, 'owner and Bo');
  assert.equal(await n('workspace_id=?', [b.workspaceId]), 0, 'nobody in another workspace');
  const row = await one("SELECT url FROM crm_notifications WHERE workspace_id=? AND user_id=?", [a.workspaceId, u2]);
  assert.match(row.url, new RegExp(`c=${conv.insertId}$`));
  await a.go(a.run({ contact_id: c.id }), 'internal_notification', { message: 'Yours', who: 'assigned' });
  assert.equal(await n('workspace_id=? AND user_id=?', [a.workspaceId, u2]), 2, 'the assigned person');
  assert.equal(await n('workspace_id=? AND user_id=?', [a.workspaceId, a.userId]), 1, 'and not the owner this time');
  await a.go(a.run({ contact_id: c.id }), 'internal_notification', { message: 'Quiet', open: 'nothing' });
  assert.equal((await one("SELECT url FROM crm_notifications WHERE workspace_id=? AND title='Quiet' LIMIT 1", [a.workspaceId])).url, '');
});

test('Send Email: drafts only by default; with CRM_WORKFLOW_EMAIL_SEND it goes through consent and the Outbound email switch', async () => {
  const a = await tenant('w42-email@example.com');
  const c = await a.contact('Pat Doe', 'pat.doe@example.com'); const stop = await a.contact('Stan Stop', 'stan@example.com');
  config.crm.workflowEmailSend = false;
  let r = await a.go(a.run({ contact_id: c.id }), 'draft_email', { subject: 'Hello', body: 'Hi Pat' });
  assert.equal(r.outcome, 'blocked'); assert.match(r.detail, /not sent/);
  assert.equal(await count("SELECT COUNT(*) n FROM crm_messages WHERE workspace_id=? AND status='queued'", [a.workspaceId]), 0);
  config.crm.workflowEmailSend = true;
  r = await a.go(a.run({ contact_id: c.id }), 'draft_email', { subject: 'Second', body: 'Hi again' });
  assert.equal(r.outcome, 'blocked', 'the workspace Outbound email switch is still off, so it stays a draft');
  const m = await one("SELECT * FROM crm_messages WHERE workspace_id=? AND subject='Second'", [a.workspaceId]);
  assert.equal(m.status, 'blocked'); assert.equal(m.source_type, 'workflow');
  await setOutboundEmail(a.scope, true);
  r = await a.go(a.run({ contact_id: c.id }), 'draft_email', { subject: 'Third', body: 'Hi once more' });
  assert.equal(r.outcome, 'ok', r.detail);
  assert.equal((await one("SELECT status FROM crm_messages WHERE workspace_id=? AND subject='Third'", [a.workspaceId])).status, 'queued', 'queued for the mail job; the job is not run here');
  r = await a.go(a.run({ contact_id: c.id }), 'draft_email', { subject: 'Dry', body: 'x' }, { dry: true });
  assert.equal(r.outcome, 'blocked'); assert.equal(await count("SELECT COUNT(*) n FROM crm_messages WHERE subject='Dry'"), 0);
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'revoked',1,'test')", [stop.id, a.workspaceId, a.projectId, 'stan@example.com']);
  r = await a.go(a.run({ contact_id: stop.id }), 'draft_email', { subject: 'Nope', body: 'x' });
  assert.equal(r.outcome, 'skipped', 'an opted-out contact is never emailed'); assert.match(r.detail, /opted out/);
});

// ---- Send Email goes down the campaign path: every guard of email-out.js deliver() applies ----
const out = await import('../src/crm/email-out.js');
let sentMail = [];
const fakeMail = async (m, o) => { sentMail.push({ m, o }); return { sent: true, response: '250 ok FAKE' }; };
async function mailTenant(email) {
  const a = await tenant(email);
  config.crm.workflowEmailSend = true; out.setTransport(fakeMail, { configured: true }); sentMail = [];
  await q(`INSERT INTO crm_workspace_settings (workspace_id, outbound_email, quiet_start, quiet_end, track_opens, sender_email, sender_name) VALUES (?,1,'00:00','00:00',0,'office@roof.example','Roof Co')
    ON DUPLICATE KEY UPDATE outbound_email=1, quiet_start='00:00', quiet_end='00:00', track_opens=0, sender_email=VALUES(sender_email), sender_name='Roof Co'`, [a.workspaceId]);
  const person = async (name, mail) => {
    const c = await a.contact(name, mail);
    await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'granted',0,'Test form')", [c.id, a.workspaceId, a.projectId, mail]);
    return c;
  };
  // Runs the step, checks it was queued on the guarded send job (never the money-message job), and returns the message row.
  const step = async (c, subject) => {
    const r = await a.go(a.run({ contact_id: c.id }), 'draft_email', { subject, body: 'Hello from the crew' });
    assert.equal(r.outcome, 'ok', r.detail);
    const m = await one("SELECT * FROM crm_messages WHERE workspace_id=? AND subject=?", [a.workspaceId, subject]);
    assert.equal(m.source_type, 'workflow'); assert.equal(m.status, 'queued');
    const job = await one("SELECT type FROM jobs WHERE workspace_id=? AND JSON_EXTRACT(payload, '$.messageId')=?", [a.workspaceId, Number(m.id)]);
    assert.equal(job.type, out.SEND_JOB, 'queued on the same job as campaign email, so deliver() runs every check');
    return m;
  };
  return { ...a, person, step };
}

test('workflow email: the bounce hold stops it, with the hold reason', async () => {
  const a = await mailTenant('w42-hold@example.com');
  const c = await a.person('Pat Doe', 'pat.doe@example.com');
  await q("INSERT INTO crm_email_health (workspace_id, suspended_until, suspend_reason) VALUES (?, DATE_ADD(NOW(), INTERVAL 1 DAY), 'Bounce rate too high')", [a.workspaceId]);
  const m = await a.step(c, 'Held');
  const r = await out.deliver(a.workspaceId, Number(m.id));
  assert.equal(r.status, 'blocked'); assert.match(r.reason, /paused/i); assert.equal(sentMail.length, 0);
});

test('workflow email: the daily cap queues it for tomorrow instead of sending', async () => {
  const a = await mailTenant('w42-cap@example.com');
  const c = await a.person('Pat Doe', 'pat.doe@example.com');
  await q('UPDATE crm_workspace_settings SET email_daily_cap=1 WHERE workspace_id=?', [a.workspaceId]);
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [a.workspaceId, a.projectId, c.id]);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, sent_at) VALUES (?,?,?,'email','outbound','x@example.com','Earlier','b','sent',?)", [a.workspaceId, a.projectId, conv.insertId, new Date().toISOString().slice(0, 23).replace('T', ' ')]);
  const m = await a.step(c, 'Over the cap');
  const r = await out.deliver(a.workspaceId, Number(m.id));
  assert.equal(r.status, 'queued'); assert.match(r.reason, /limit|Warmup/i); assert.equal(sentMail.length, 0);
});

test('workflow email: a sent one carries the unsubscribe link and the List-Unsubscribe header', async () => {
  const a = await mailTenant('w42-unsub@example.com');
  const c = await a.person('Pat Doe', 'pat.doe@example.com');
  const m = await a.step(c, 'With unsubscribe');
  const r = await out.deliver(a.workspaceId, Number(m.id));
  assert.equal(r.status, 'sent', JSON.stringify(r));
  assert.equal(sentMail.length, 1); assert.equal(sentMail[0].m.to, 'pat.doe@example.com');
  assert.match(sentMail[0].m.text, /Unsubscribe: .*\/u\//);
  assert.match(sentMail[0].m.headers['List-Unsubscribe'], /\/u\//);
});

test('workflow email: a contact on a blocked domain is blocked, and nobody is mailed from another workspace', async () => {
  const a = await mailTenant('w42-blockdom@example.com');
  const c = await a.person('Pat Doe', 'pat.doe@blocked.example');
  await q("INSERT INTO crm_blocked_domains (workspace_id, domain, reason) VALUES (?,'blocked.example','test')", [a.workspaceId]);
  const m = await a.step(c, 'Blocked domain');
  const r = await out.deliver(a.workspaceId, Number(m.id));
  assert.equal(r.status, 'blocked'); assert.equal(sentMail.length, 0);
  // the message belongs to its workspace only: another workspace cannot deliver it
  const b = await tenant('w42-blockdom-b@example.com');
  assert.equal((await out.deliver(b.workspaceId, Number(m.id))).status, 'missing');
  out.setTransport(null);
});
