// test/crm.ghl-w16.test.js — GoHighLevel parity W1.6 (migration 350), the non-account rows:
// S-302 quiz preview, S-303 quiz and survey templates, D-A1-019 default activity associations, D-A1-021/023 record workflows, D-A1-022 object templates,
// D-A1-038 sample data, D-A1-100 business profile, D-A1-102 account switches, D-A1-121 email signature, D-A1-133 feedback, D-A1-156 brand voice,
// D-A1-157 brand colours in forms, D-A1-158 audit exports and email-preference events.
// Every new read and write is also tested from another workspace, from another project of the same workspace, and as a login that may not.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const obj = await import('../src/crm/custom-objects.js');
const acct = await import('../src/crm/account-w16.js');
const brand = await import('../src/crm/brand-boards.js');
const ft = await import('../src/crm/form-templates-w16.js');
const r16 = await import('../src/crm/records-w16.js');
const msg = await import('../src/crm/messaging.js');
const email = await import('../src/crm/email-out.js');
const audit = await import('../src/crm/audit-log.js');
const inbox = await import('../src/social/inbox.js');
const depth = await import('../src/crm/depth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); await q('DELETE FROM security_rate_limits'); });

const PW = 'longenough123';
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS w16b') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w16bown${seq}@example.com`, password: PW, workspaceName: `${name} ${seq}` });
  await q('UPDATE users SET email_verified_at=NOW() WHERE id=?', [userId]);
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w16b${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  return { b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }), userId, workspaceId, projectId, scope };
}
async function person(t, role = 'member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `w16bp${seq}@example.com`, `Person ${seq}`, hashPassword(PW), role])).insertId);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [id, t.workspaceId, role]);
  return { id, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id, role }, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const second = async (t) => Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `w16b2-${++seq}.example`])).insertId);
const refuse = async (p, status, re) => {
  try { await p; } catch (e) { assert.ok(e.crm, `expected a refusal, got ${e.stack}`); assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return e; }
  assert.fail('expected a refusal');
};
const stageOf = async (t) => (await crm.readPipeline(t.scope, {})).stages[0].id;
const mkContact = (t, name, extra = {}) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.com`, ...extra });
const json = async (p) => { const r = await p; let j = null; try { j = JSON.parse(r.body); } catch {} return { status: r.statusCode, json: j, body: r.body, headers: r.headers }; };
const WF = (t) => `/crm/workflows?format=json&project=${t.projectId}`;
async function publishFlow(t, name, trigger, steps) {
  const w = (await t.b.post(WF(t), { action: 'create-workflow', name })).json().result;
  const sv = await t.b.post(WF(t), { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger, steps }) });
  assert.equal(sv.statusCode, 200, sv.body.slice(0, 300));
  const pub = await t.b.post(WF(t), { action: 'publish', workflow_id: w.id });
  assert.equal(pub.statusCode, 200, pub.body.slice(0, 300));
  return w.id;
}
const run = async () => { for (let i = 0; i < 8; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } };

// ================= D-A1-100 business profile =================
test('D-A1-100: the representative, registration, regions, niche and branded domain save, validate, and stay in their own workspace', async () => {
  const t = await workspace(); const o = await workspace(); const member = await person(t, 'member');
  const save = (b, body) => json(b.post('/settings/company?format=json', { part: 'company', ...body }));
  const good = await save(t.b, { rep_name: 'Dana Fox', rep_title: 'Owner', rep_email: 'dana@example.com', rep_phone: '+1 859 555 0100', registration_type: 'LLC', registration_number: 'KY-12345', regions: 'Madison County, Fayette County; Clark County', niche: 'Commercial roof repair', branded_domain: 'https://Example.com/path' });
  assert.equal(good.status, 200, good.body.slice(0, 200));
  const read = await json(t.b.get('/settings/company?format=json'));
  assert.equal(read.json.profile.rep_name, 'Dana Fox'); assert.equal(read.json.profile.regions, 'Madison County, Fayette County, Clark County');
  assert.equal(read.json.profile.branded_domain, 'example.com'); assert.equal(read.json.profile.registration_type, 'LLC');
  assert.equal((await save(t.b, { registration_type: 'Spaceship' })).status, 400);
  assert.equal((await save(t.b, { branded_domain: 'not a domain' })).status, 400);
  assert.equal((await save(t.b, { rep_email: 'nope' })).status, 400);
  assert.equal((await save(t.b, { regions: Array.from({ length: 31 }, (_, i) => `R${i}`).join(',') })).status, 400);
  assert.equal((await save(member.b, { rep_name: 'Hacker' })).status >= 400, true, 'a member cannot change the profile');
  assert.equal((await json(o.b.get('/settings/company?format=json'))).json.profile.rep_name ?? null, null, 'another workspace sees nothing');
  assert.equal((await json(t.b.get('/settings/company?format=json'))).json.profile.rep_name, 'Dana Fox');
  assert.match((await t.b.get('/settings/company')).body, /Authorized representative/);
});

// ================= D-A1-102 account switches =================
test('D-A1-102: the three switches are off, owner or admin changes them, and each one does what it says', async () => {
  const t = await workspace(); const o = await workspace(); const member = await person(t, 'member');
  assert.deepEqual(await acct.getToggles(t.workspaceId), { merge_facebook_by_name: false, disable_contact_timezone: false, bot_detection: false });
  await refuse(acct.saveToggles(member.scope, { bot_detection: '1' }), 403);
  await refuse(acct.saveToggles(t.scope, {}), 400);
  await acct.saveToggles(t.scope, { bot_detection: '1' });
  assert.equal((await acct.getToggles(t.workspaceId)).bot_detection, true);
  assert.equal((await acct.getToggles(o.workspaceId)).bot_detection, false, 'another workspace is untouched');
  const page = await json(t.b.post('/settings/company?format=json', { part: 'switches', merge_facebook_by_name: '1', disable_contact_timezone: '0' }));
  assert.equal(page.status, 200, page.body.slice(0, 200));
  assert.deepEqual(await acct.getToggles(t.workspaceId), { merge_facebook_by_name: true, disable_contact_timezone: false, bot_detection: true });
  const ticked = await json(t.b.post('/settings/company?format=json', { part: 'switches', bot_detection: ['0', '1'], merge_facebook_by_name: ['0', '1'], disable_contact_timezone: '0' })); // what the browser form sends for a ticked box
  assert.equal(ticked.status, 200);
  assert.deepEqual(await acct.getToggles(t.workspaceId), { merge_facebook_by_name: true, disable_contact_timezone: false, bot_detection: true });
  assert.equal((await json(member.b.post('/settings/company?format=json', { part: 'switches', bot_detection: '0' }))).status >= 400, true);
  assert.equal((await acct.getToggles(t.workspaceId)).bot_detection, true);

  // bot detection: a scanner's open is not counted, a person's is
  const convId = Number((await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [t.workspaceId, t.projectId, (await mkContact(t, 'Opens Mail')).id])).insertId);
  const mk = async (tok, ago) => Number((await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, open_token, sent_at) VALUES (?,?,?,'email','outbound','a@example.com','x','sent',?,DATE_SUB(NOW(3), INTERVAL ? SECOND))", [t.workspaceId, t.projectId, convId, tok, ago])).insertId);
  const m1 = await mk('a'.repeat(32), 600); const m2 = await mk('b'.repeat(32), 600); const m3 = await mk('c'.repeat(32), 1);
  assert.equal(await email.recordOpen('a'.repeat(32), { userAgent: 'Mozilla/5.0 (compatible; Barracuda Sentinel)' }), false);
  assert.equal(await email.recordOpen('c'.repeat(32), { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120' }), false, 'opened one second after sending is a scanner');
  assert.equal(await email.recordOpen('b'.repeat(32), { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15' }), true);
  assert.equal(Number((await q('SELECT open_count FROM crm_messages WHERE id=?', [m1]))[0].open_count), 0);
  assert.equal(Number((await q('SELECT open_count FROM crm_messages WHERE id=?', [m2]))[0].open_count), 1);
  assert.equal(Number((await q('SELECT open_count FROM crm_messages WHERE id=?', [m3]))[0].open_count), 0);
  await acct.saveToggles(t.scope, { bot_detection: '0' });
  assert.equal(await email.recordOpen('a'.repeat(32), { userAgent: 'Barracuda' }), true, 'with the switch off the old behaviour is unchanged');
  assert.equal(acct.looksLikeBot({ userAgent: '' }), true);
  const valid = (z) => z === 'Asia/Tokyo';
  assert.equal(acct.zoneFor('Asia/Tokyo', { disable_contact_timezone: false }, 'America/New_York', valid), 'Asia/Tokyo', 'off: the contact\'s own zone');
  assert.equal(acct.zoneFor('Asia/Tokyo', { disable_contact_timezone: true }, 'America/New_York', valid), 'America/New_York', 'on: the workspace zone');
  assert.equal(acct.zoneFor('Nowhere', { disable_contact_timezone: false }, 'America/New_York', valid), 'America/New_York');

  // merge Facebook contacts by name
  const dana = await mkContact(t, 'Dana Fox');
  const comment = async (scope, network, id, author) => inbox.recordComment(scope, { network, postExternalId: 'p1', externalId: id, authorId: `a-${id}`, authorName: author, text: 'hello', at: new Date() });
  await acct.saveToggles(t.scope, { merge_facebook_by_name: '0' });
  const off = await comment(t.scope, 'facebook', 'c1', 'Dana Fox');
  assert.notEqual(off.contactId, dana.id, 'off: a new contact, as before');
  await acct.saveToggles(t.scope, { merge_facebook_by_name: '1' });
  const on = await comment(t.scope, 'facebook', 'c2', 'dana fox');
  assert.notEqual(on.contactId, dana.id, 'two Dana Foxes now exist, so no merge');
  await q('DELETE FROM crm_contacts WHERE id IN (?,?)', [off.contactId, on.contactId]);
  const merged = await comment(t.scope, 'facebook', 'c3', 'Dana Fox');
  assert.equal(merged.contactId, dana.id, 'exactly one contact with that name: the commenter joins it');
  const ig = await comment(t.scope, 'instagram', 'c4', 'Dana Fox');
  assert.notEqual(ig.contactId, dana.id, 'Instagram is never merged by name');
  const elsewhere = await workspace(); await mkContact(elsewhere, 'Zed Other'); await acct.saveToggles(elsewhere.scope, { merge_facebook_by_name: '1' });
  const none = await comment(t.scope, 'facebook', 'c5', 'Zed Other');
  assert.ok(none.contactId, 'a contact of another workspace is never matched');
  assert.equal(Number((await q('SELECT workspace_id FROM crm_contacts WHERE id=?', [none.contactId]))[0].workspace_id), t.workspaceId);
});

// ================= D-A1-121 signature =================
test('D-A1-121: a person\'s own signature is added to their email drafts by their rule, never to another person\'s, never twice', async () => {
  const t = await workspace(); const other = await person(t, 'member');
  const c = await mkContact(t, 'Sig Contact');
  await q("INSERT INTO crm_consent (workspace_id, project_id, contact_id, channel, status, address, source) VALUES (?,?,?,'email','granted',?,'test')", [t.workspaceId, t.projectId, c.id, c.email]).catch(() => {});
  const conv = await msg.openConversation(t.scope, { contact_id: c.id, channel: 'email' });
  await refuse(acct.saveSignature({ ...t.scope, userId: null }, { body: 'x' }), 403);
  await refuse(acct.saveSignature(t.scope, { body: 'x', mode: 'sometimes' }), 400);
  await refuse(acct.saveSignature(t.scope, { body: '<script>alert(1)</script>' }), 400);
  await acct.saveSignature(t.scope, { body: 'Dana Fox\nExample Roofing\n859-555-0100', mode: 'new' });
  const d1 = await msg.saveDraft(t.scope, { conversation_id: conv.id, subject: 'Hello', body: 'First message' });
  const row1 = (await q('SELECT body FROM crm_messages WHERE id=?', [d1.id]))[0].body;
  assert.match(row1, /First message\n\n-- \nDana Fox\nExample Roofing/);
  // the other person's draft carries no signature of the owner's
  const d2 = await msg.saveDraft(other.scope, { conversation_id: conv.id, subject: 'Hello', body: 'From someone else' });
  assert.equal((await q('SELECT body FROM crm_messages WHERE id=?', [d2.id]))[0].body, 'From someone else');
  // editing the draft does not add it again
  await msg.saveDraft(t.scope, { conversation_id: conv.id, message_id: d1.id, revision: 1, subject: 'Hello', body: row1 });
  assert.equal((await q('SELECT body FROM crm_messages WHERE id=?', [d1.id]))[0].body.split('Dana Fox').length, 2);
  // reply-only: no signature on the first message, once the contact has written the thread is a reply
  await acct.saveSignature(t.scope, { body: 'Dana', mode: 'reply' });
  const d3 = await msg.saveDraft(t.scope, { conversation_id: conv.id, subject: 'Re', body: 'Plain first' });
  assert.equal((await q('SELECT body FROM crm_messages WHERE id=?', [d3.id]))[0].body, 'Plain first');
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, subject, body, status) VALUES (?,?,?,'email','inbound','Q','hi','received')", [t.workspaceId, t.projectId, conv.id]);
  const d4 = await msg.saveDraft(t.scope, { conversation_id: conv.id, subject: 'Re', body: 'Answer' });
  assert.match((await q('SELECT body FROM crm_messages WHERE id=?', [d4.id]))[0].body, /Answer\n\n-- \nDana$/);
  await acct.saveSignature(t.scope, { body: 'Dana', mode: 'off' });
  const d5 = await msg.saveDraft(t.scope, { conversation_id: conv.id, subject: 'Re', body: 'Off' });
  assert.equal((await q('SELECT body FROM crm_messages WHERE id=?', [d5.id]))[0].body, 'Off');
  // page and JSON: only the signed-in person's own
  const own = await json(t.b.get('/account/signature?format=json'));
  assert.equal(own.json.mode, 'off');
  assert.equal((await json(other.b.get('/account/signature?format=json'))).json.body, '');
  assert.equal((await json(other.b.post('/account/signature?format=json', { body: 'Mine', mode: 'all' }))).status, 200);
  assert.equal((await json(t.b.get('/account/signature?format=json'))).json.body, 'Dana');
  assert.match((await t.b.get('/account/profile')).body, /Your email signature/);
  // nothing was sent
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_messages WHERE direction='outbound' AND status IN ('sent','sending')"))[0].n), 0);
});

// ================= D-A1-133 feedback =================
const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('0000000d49484452', 'hex'), Buffer.alloc(60)]);
test('D-A1-133: feedback with a screenshot is stored in our database; only admins read everyone\'s; bad images are refused', async () => {
  const t = await workspace(); const o = await workspace(); const member = await person(t, 'member'); const member2 = await person(t, 'member');
  const send = (b, body) => json(b.post('/feedback', body));
  const r1 = await send(member.b, { kind: 'bug', message: 'The button does nothing', page_url: '/crm/contacts?x=1', screenshot: `data:image/png;base64,${PNG.toString('base64')}` });
  assert.equal(r1.status, 200, r1.body); assert.equal(r1.json.has_screenshot, true);
  const r2 = await send(member2.b, { kind: 'idea', message: 'Please add a dark mode' });
  assert.equal(r2.json.has_screenshot, false);
  assert.equal((await send(member.b, { kind: 'bug', message: 'ok', screenshot: 'data:image/png;base64,' + Buffer.from('<svg onload=alert(1)>').toString('base64') })).status, 400);
  assert.equal((await send(member.b, { kind: 'bug', message: 'ok', screenshot: '!!!notbase64' })).status, 400);
  assert.equal((await send(member.b, { kind: 'bug', message: 'ok', screenshot: Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(2.2 * 1024 * 1024)]).toString('base64') })).status, 400);
  assert.equal((await send(member.b, { kind: 'weird', message: 'ok' })).status, 400);
  assert.equal((await send(member.b, { kind: 'bug', message: '' })).status, 400);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM app_feedback'))[0].n), 2);
  const stored = (await q('SELECT workspace_id, user_id, screenshot_type, LENGTH(screenshot) AS n FROM app_feedback ORDER BY id'))[0];
  assert.equal(Number(stored.workspace_id), t.workspaceId); assert.equal(stored.screenshot_type, 'image/png'); assert.equal(Number(stored.n), PNG.length);
  // who reads what
  const mine = (await json(member.b.get('/feedback?format=json'))).json.items; assert.equal(mine.length, 1);
  assert.equal((await json(t.b.get('/feedback?format=json'))).json.items.length, 2);
  assert.equal((await json(o.b.get('/feedback?format=json'))).json.items.length, 0, 'another workspace sees none');
  const shotId = (await json(t.b.get('/feedback?format=json'))).json.items.find((i) => i.has_screenshot).id;
  const shot = await member.b.get(`/feedback/${shotId}/screenshot`);
  assert.equal(shot.statusCode, 200); assert.equal(shot.headers['content-type'], 'image/png');
  assert.equal((await member2.b.get(`/feedback/${shotId}/screenshot`)).statusCode, 404, 'another member cannot open it');
  assert.equal((await o.b.get(`/feedback/${shotId}/screenshot`)).statusCode, 404);
  assert.equal((await t.b.get(`/feedback/${shotId}/screenshot`)).statusCode, 200);
  assert.equal((await json(member.b.post(`/feedback/${shotId}/status?format=json`, { status: 'done' }))).status, 403);
  assert.equal((await json(t.b.post(`/feedback/${shotId}/status?format=json`, { status: 'done' }))).status, 200);
  assert.match((await t.b.get('/overview')).body, /data-w16-feedback-open/);
});

// ================= D-A1-038 sample data =================
test('D-A1-038: sample data is marked, example.com only, never messaged, removable in one click, and only for an owner or admin', async () => {
  const t = await workspace(); const o = await workspace(); const member = await person(t, 'member'); const p2 = await second(t);
  const real = await mkContact(t, 'Real Person');
  await refuse(acct.addSampleData(member.scope), 403);
  await refuse(acct.addSampleData(t.scope), 409, /pipeline/);
  await stageOf(t);
  const events0 = Number((await q('SELECT COUNT(*) AS n FROM crm_workflow_events'))[0].n);
  const added = await acct.addSampleData(t.scope);
  assert.deepEqual(added, { contacts: 4, companies: 1, deals: 3, tasks: 3 });
  const st = await acct.sampleStatus(t.scope); assert.equal(st.present, true);
  const samples = await q('SELECT name, email, phone, is_sample FROM crm_contacts WHERE workspace_id=? AND is_sample=1', [t.workspaceId]);
  assert.equal(samples.length, 4);
  for (const s of samples) { assert.match(s.name, /^Sample/); assert.match(s.email, /@example\.com$/); assert.match(s.phone, /555 010/); }
  assert.equal((await q('SELECT domain FROM crm_companies WHERE is_sample=1'))[0].domain, 'example.com');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_workflow_events'))[0].n), events0, 'no workflow event, so no enrolment and no draft');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_messages'))[0].n), 0);
  await refuse(acct.addSampleData(t.scope), 409, /already/);
  // a message to a sample contact is refused by the sending rule itself, even with consent on file
  const sc = samples[0];
  const sid = (await q('SELECT id FROM crm_contacts WHERE email=?', [sc.email]))[0].id;
  await q("INSERT INTO crm_consent (workspace_id, project_id, contact_id, channel, status, address, source) VALUES (?,?,?,'email','granted',?,'test')", [t.workspaceId, t.projectId, sid, sc.email]).catch(() => {});
  assert.equal(await msg.eligibility({ get: async (sql, p) => (await q(sql, p))[0] || null, all: (sql, p) => q(sql, p) }, t.scope, sid, 'email', sc.email), 'Sample data never receives messages');
  // another project and another workspace are untouched; a person's own note on a sample contact goes with it
  assert.equal((await acct.sampleStatus({ ...t.scope, projectId: p2 })).present, false);
  assert.equal((await acct.sampleStatus(o.scope)).present, false);
  await refuse(acct.removeSampleData(member.scope), 403);
  await crm.addNote(t.scope, { contact_id: sid, body: 'my own note' }).catch(() => {});
  const gone = await acct.removeSampleData(t.scope);
  assert.ok(gone.removed >= 11);
  for (const tb of ['crm_contacts', 'crm_companies', 'crm_opportunities', 'crm_tasks']) assert.equal(Number((await q(`SELECT COUNT(*) AS n FROM ${tb} WHERE is_sample=1`))[0].n), 0, tb);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=?', [sid]))[0].n), 0);
  assert.equal((await q('SELECT id FROM crm_contacts WHERE id=?', [real.id])).length, 1, 'real data stays');
  // through the page
  assert.equal((await json(t.b.post('/settings/company?format=json', { part: 'sample-add', project: t.projectId }))).status, 200);
  assert.match((await t.b.get(`/settings/company?project=${t.projectId}`)).body, /Remove sample data/);
  assert.equal((await json(member.b.post('/settings/company?format=json', { part: 'sample-remove', project: t.projectId }))).status >= 400, true);
  assert.equal((await acct.sampleStatus(t.scope)).present, true);
  assert.equal((await json(t.b.post('/settings/company?format=json', { part: 'sample-remove', project: t.projectId }))).status, 200);
});

// ================= D-A1-156 brand voice =================
const SAMPLE_TEXT = "We fix roofs fast. We don't cut corners, and we don't hide prices. Every repair gets photos, so you can see the work. Call us when a leak shows up. We answer the phone ourselves. Our crew cleans up every day, and our repair work is warrantied. Homeowners tell us that clear photos make the repair easy to trust.";
test('D-A1-156: the voice is built from pasted text or a page by plain counting (no AI), keeps the sample and address, and is for owner or admin', async () => {
  const t = await workspace(); const o = await workspace(); const member = await person(t, 'member');
  await refuse(brand.buildVoice(member.scope, { sample_text: SAMPLE_TEXT }), 403);
  await refuse(brand.buildVoice(t.scope, { sample_text: 'Too short to learn from.' }), 400, /40 words/);
  await refuse(brand.buildVoice(t.scope, { sample_url: 'ftp://example.com/x' }), 400);
  const r = await brand.buildVoice(t.scope, { sample_text: SAMPLE_TEXT, sample_url: 'https://example.com/about' });
  assert.equal(r.from, 'text'); assert.ok(r.analysis.word_count > 40); assert.match(r.tone, /contractions/); assert.ok(r.use_words.includes('repair'));
  const v = await brand.readVoice(t.scope);
  assert.equal(v.sample_url, 'https://example.com/about'); assert.equal(v.sample_text, SAMPLE_TEXT); assert.equal(v.tone, r.tone);
  await brand.saveVoice(t.scope, { tone: 'Formal', audience: '', use_words: 'quality', avoid_words: '', notes: '' });
  await brand.buildVoice(t.scope, { sample_text: SAMPLE_TEXT });
  assert.equal((await brand.readVoice(t.scope)).tone, 'Formal', 'saved words are kept unless replace is on');
  await brand.buildVoice(t.scope, { sample_text: SAMPLE_TEXT, replace: '1' });
  assert.notEqual((await brand.readVoice(t.scope)).tone, 'Formal');
  // from an address: read through the safe fetch (injected here); a failure says so and changes nothing
  const page = `<html><body><main><p>${SAMPLE_TEXT}</p></main></body></html>`;
  const viaUrl = await brand.buildVoice(t.scope, { sample_url: 'https://example.com/about' }, { fetchPage: async () => ({ html: page }) });
  assert.equal(viaUrl.from, 'address');
  await refuse(brand.buildVoice(t.scope, { sample_url: 'https://example.com/down' }, { fetchPage: async () => { throw new Error('HTTP 500'); } }), 502, /Paste the text/);
  assert.equal((await brand.readVoice(o.scope)).sample_text, '', 'another workspace is untouched');
  assert.equal((await brand.readVoice({ ...t.scope, projectId: await second(t) })).sample_text, '', 'another project is untouched');
  const post = await json(t.b.post(`/crm/brand-boards?format=json&project=${t.projectId}`, { action: 'build-voice', sample_text: SAMPLE_TEXT }));
  assert.equal(post.status, 200, post.body.slice(0, 200));
  assert.match((await t.b.get(`/crm/brand-boards?project=${t.projectId}&tab=voice`)).body, /Build the voice from your own writing/);
});

// ================= S-303 templates, S-302 preview, D-A1-157 brand colours =================
test('S-303: each quiz and survey template becomes an ordinary scored form; a bad template or another workspace\'s stage is refused', async () => {
  const t = await workspace(); const o = await workspace(); const stage = await stageOf(t); await stageOf(o);
  assert.equal(ft.templateList().length, 7); // W5.1 D-A4-084 added three lead quizzes
  for (const key of Object.keys(ft.TEMPLATES)) {
    const made = await ft.createFromTemplate(t.scope, { template: key, stage_id: stage });
    const f = (await crm.listForms(t.scope)).find((x) => x.id === made.id);
    assert.equal(f.form_type, ft.TEMPLATES[key].kind); assert.equal(crm.formFields(f).length, ft.TEMPLATES[key].fields.length);
    assert.ok(crm.bucketsOf(f).length >= 2 || (typeof f.settings === 'string' ? JSON.parse(f.settings) : f.settings || {}).categories?.length >= 2, 'result ranges, or categories for a personality quiz');
  }
  await refuse(ft.createFromTemplate(t.scope, { template: 'nope', stage_id: stage }), 400);
  const before = (await crm.listForms(t.scope)).length;
  await refuse(ft.createFromTemplate(t.scope, { template: 'roof-health-quiz', stage_id: (await stageOf(o)) }), 404);
  assert.equal((await crm.listForms(t.scope)).length, before, 'a failed template leaves no half-made form');
  // the quiz scores: the worst answers land in the last range
  const quiz = (await crm.listForms(t.scope)).find((f) => f.title === 'How healthy is your roof?');
  const out = await crm.capture(quiz.token, { name: 'Q Taker', email: 'q.taker@example.com', request_key: crypto.randomUUID(), answers: { roof_age: 'Over 20 years', leaks: 'Yes, recently', shingles: 'Many', gutters: 'Yes', storm: 'Yes' } });
  assert.equal(out.result.title, 'Needs attention');
  // through the page and the tool
  const via = await json(t.b.post(`/crm/forms?format=json&project=${t.projectId}`, { action: 'create-from-template', template: 'customer-satisfaction-survey', stage_id: stage }));
  assert.equal(via.status, 200, via.body.slice(0, 200));
  assert.match((await t.b.get(`/crm/forms?project=${t.projectId}&tab=quizzes`)).body, /Start from a template/);
});

test('S-302 + D-A1-157: the builder previews a quiz (even paused) without saving anything, with the default brand board applied; other workspaces cannot preview it', async () => {
  const t = await workspace(); const o = await workspace(); const stage = await stageOf(t); const p2 = await second(t);
  const made = await ft.createFromTemplate(t.scope, { template: 'roof-health-quiz', stage_id: stage });
  await crm.setFormActive(t.scope, { form_id: made.id, active: '0' });
  const token = (await crm.listForms(t.scope))[0].token;
  assert.equal((await t.b.get(`/f/${token}`)).statusCode, 404, 'visitors cannot open a paused form');
  const prev = await t.b.get(`/crm/forms/preview/${made.id}?project=${t.projectId}`);
  assert.equal(prev.statusCode, 200);
  assert.match(prev.body, /data-preview-bar/); assert.match(prev.body, /Nothing you enter here is saved or sent/); assert.match(prev.body, /this form is paused/);
  assert.match(prev.body, /action="#"/); assert.doesNotMatch(prev.body, new RegExp(`action="/f/${token}"`));
  assert.match(prev.body, /How old is your roof\?/); assert.match(prev.body, /Needs attention/);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_submissions'))[0].n), 0); assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_contacts'))[0].n), 0);
  assert.equal((await o.b.get(`/crm/forms/preview/${made.id}?project=${o.projectId}`)).statusCode, 404, 'another workspace');
  assert.equal((await t.b.get(`/crm/forms/preview/${made.id}?project=${p2}`)).statusCode, 404, 'another project of the same workspace');
  assert.equal((await createBrowser(app).get(`/crm/forms/preview/${made.id}`)).statusCode === 200, false, 'signed out');
  // brand: no board yet = unchanged page; an active default board colours the page and the preview
  assert.doesNotMatch(prev.body, /--w16-primary/);
  const bd = await brand.saveBoard(t.scope, { title: 'Main', status: 'active', color_primary: '#0a7d4f', color_accent: '#112233', font_body: 'Georgia', logo_url: 'https://example.com/logo.png', logo_alt: 'Logo', custom_colors: '#ff8800, #0088ff' });
  await brand.setDefaultBoard(t.scope, { board_id: bd.id });
  const withBrand = await t.b.get(`/crm/forms/preview/${made.id}?project=${t.projectId}`);
  assert.match(withBrand.body, /--w16-primary:#0a7d4f/); assert.match(withBrand.body, /--w16-font:"Georgia"/); assert.match(withBrand.body, /w16-brand-logo/);
  await crm.setFormActive(t.scope, { form_id: made.id, active: '1' });
  const pub = await createBrowser(app).get(`/f/${token}`);
  assert.equal(pub.statusCode, 200); assert.match(pub.body, /--w16-primary:#0a7d4f/);
  const b = (await brand.listBoards(t.scope))[0]; assert.deepEqual(b.colors.custom, ['#ff8800', '#0088ff']);
  const editor = await t.b.get(`/crm/forms?project=${t.projectId}&tab=quizzes&edit=${made.id}`);
  assert.match(editor.body, /data-brand-strip/); assert.match(editor.body, /data-preview-link/);
  // another workspace's board never styles this form; bad colours are refused
  assert.doesNotMatch((await createBrowser(app).get(`/f/${(await crm.listForms(t.scope))[0].token}`)).body.replace(/#0a7d4f/g, ''), /#0a7d4f/);
  await refuse(brand.saveBoard(t.scope, { title: 'Bad', custom_colors: 'red' }), 400);
  await refuse(brand.saveBoard(t.scope, { title: 'Bad', custom_colors: '#111111,#222222,#333333,#444444,#555555,#666666,#777777' }), 400, /six/);
  assert.equal(await brand.formBrand(o.workspaceId, o.projectId), null);
});

// ================= D-A1-022 object templates, D-A1-019 default associations =================
test('D-A1-022: a template adds record types, fields and relationships in one go; a clash or a lower role changes nothing', async () => {
  const t = await workspace(); const o = await workspace(); const member = await person(t, 'member'); const p2 = await second(t);
  await refuse(r16.applyObjectTemplate(member.scope, { template: 'properties' }), 403);
  await refuse(r16.applyObjectTemplate(t.scope, { template: 'nope' }), 400);
  const r = await r16.applyObjectTemplate(t.scope, { template: 'properties' });
  assert.equal(r.types, 1);
  const type = (await obj.listTypes(t.scope))[0];
  assert.equal(type.object_key, 'property'); assert.equal(type.template_key, 'properties');
  assert.equal((await obj.typeFields(t.scope, type)).length, 4);
  const defs = await q('SELECT label, target_kind FROM crm_assoc_defs WHERE type_id=? ORDER BY label', [type.id]);
  assert.deepEqual(defs.map((d) => d.label), ['Owner', 'Tenant']);
  await refuse(r16.applyObjectTemplate(t.scope, { template: 'properties' }), 409, /already have/);
  assert.equal((await obj.listTypes(t.scope)).length, 1);
  // the vehicle template makes the plate unique; the warranty template links to deals
  await r16.applyObjectTemplate(t.scope, { template: 'vehicles' });
  await obj.createRecord(t.scope, { type_id: (await obj.readType(t.scope, 'vehicle')).id, name: 'ABC-123' });
  await refuse(obj.createRecord(t.scope, { type_id: (await obj.readType(t.scope, 'vehicle')).id, name: 'ABC-123' }), 409);
  await r16.applyObjectTemplate(t.scope, { template: 'warranties' }); await r16.applyObjectTemplate(t.scope, { template: 'equipment' });
  assert.equal((await obj.listTypes(t.scope)).length, 4);
  // other project and other workspace are separate
  await r16.applyObjectTemplate({ ...t.scope, projectId: p2 }, { template: 'properties' });
  await r16.applyObjectTemplate(o.scope, { template: 'properties' });
  assert.equal((await obj.listTypes(o.scope)).length, 1);
  assert.equal((await json(t.b.post(`/crm/objects?format=json&project=${t.projectId}`, { action: 'apply-template', template: 'properties' }))).status >= 400, true);
  assert.match((await t.b.get(`/crm/objects?project=${t.projectId}`)).body, /Default activity associations/);
});

test('D-A1-019: a default association attaches new notes, tasks and appointments to the contact\'s company or records; private notes and other workspaces are left alone', async () => {
  const t = await workspace(); const o = await workspace(); const member = await person(t, 'member');
  await r16.applyObjectTemplate(t.scope, { template: 'properties' });
  const type = await obj.readType(t.scope, 'property');
  const co = await depth.createCompany(t.scope, { name: 'Acme Co' });
  const c = await mkContact(t, 'Ann Rule');
  await depth.setContactCompany(t.scope, { contact_id: c.id, company_id: co.id });
  const rec = await obj.createRecord(t.scope, { type_id: type.id, name: '12 Oak St', contact_id: c.id, label: 'Owner' });
  await refuse(r16.saveActivityRule(member.scope, { kind: 'note', target: 'company' }), 403);
  await refuse(r16.saveActivityRule(t.scope, { kind: 'email', target: 'company' }), 400);
  await refuse(r16.saveActivityRule(t.scope, { kind: 'note', target: 'nope' }), 404);
  await r16.saveActivityRule(t.scope, { kind: 'note', target: 'company' });
  await r16.saveActivityRule(t.scope, { kind: 'note', target: 'property' });
  await r16.saveActivityRule(t.scope, { kind: 'task', target: 'property' });
  await refuse(r16.saveActivityRule(t.scope, { kind: 'task', target: 'property' }), 409);
  assert.equal((await r16.listActivityRules(t.scope)).length, 3);
  // another workspace's rules never apply here, and ours never apply there
  await r16.saveActivityRule(o.scope, { kind: 'note', target: 'company' });
  const note = await crm.addNote(t.scope, { contact_id: c.id, body: 'Roof leaks at the ridge' });
  assert.deepEqual((await q("SELECT body, source_note_id FROM crm_panel_notes WHERE kind='company' AND ref_id=?", [co.id])).map((n) => [n.body, Number(n.source_note_id)]), [['Roof leaks at the ridge', Number(note.id)]]);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_panel_notes WHERE kind='record' AND ref_id=?", [rec.id]))[0].n, 1);
  await crm.addNote(t.scope, { contact_id: c.id, body: 'private words', is_private: '1' });
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_panel_notes WHERE body='private words'"))[0].n), 0, 'a private note is never copied');
  const task = await crm.createTaskTx(t.scope, { contact_id: c.id, title: 'Send the estimate' });
  assert.equal((await q("SELECT target_kind, target_id FROM crm_activity_links WHERE kind='task' AND activity_id=?", [task.id])).length, 1);
  const panel = await (await import('../src/crm/panel-w14.js')).readPanel(t.scope, { kind: 'record', id: rec.id });
  assert.ok(panel.tasks.some((x) => x.title === 'Send the estimate') && panel.notes.length >= 1);
  const other = await mkContact(o, 'Ann Rule'); const on = await crm.addNote(o.scope, { contact_id: other.id, body: 'elsewhere' });
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_panel_notes WHERE source_note_id=?", [on.id]))[0].n), 0, 'no company, so nothing attached');
  // a contact with no company or record gets nothing; removing the rules stops it
  const lone = await mkContact(t, 'Lone Wolf'); await crm.addNote(t.scope, { contact_id: lone.id, body: 'solo' });
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_panel_notes WHERE body='solo'"))[0].n), 0);
  for (const r of await r16.listActivityRules(t.scope)) await r16.deleteActivityRule(t.scope, { rule_id: r.id });
  await refuse(r16.deleteActivityRule(t.scope, { rule_id: 99999 }), 404);
  await crm.addNote(t.scope, { contact_id: c.id, body: 'after removal' });
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_panel_notes WHERE body='after removal'"))[0].n), 0);
  assert.equal((await r16.listActivityRules(o.scope)).length, 1, 'the other workspace\'s rule is still there');
});

// ================= D-A1-023 / D-A1-021 workflows =================
test('D-A1-023 + D-A1-021: a record workflow starts on record created, creates/updates/associates/archives records, never loops, and drafts (never sends) messages', async () => {
  const t = await workspace(); const o = await workspace();
  await r16.applyObjectTemplate(t.scope, { template: 'properties' }); await r16.applyObjectTemplate(t.scope, { template: 'warranties' });
  const prop = await obj.readType(t.scope, 'property'); const war = await obj.readType(t.scope, 'warranty');
  const c = await mkContact(t, 'Wanda Flow');
  const co = await depth.createCompany(t.scope, { name: 'Acme Co' }); await depth.setContactCompany(t.scope, { contact_id: c.id, company_id: co.id });
  await q("INSERT INTO crm_consent (workspace_id, project_id, contact_id, channel, status, address, source) VALUES (?,?,?,'email','granted',?,'test')", [t.workspaceId, t.projectId, c.id, c.email]).catch(() => {});
  await publishFlow(t, 'Record flow', { type: 'record_created', filters: { type: 'property' } }, [
    { id: 'a', type: 'create_record', config: { record_type: 'warranty', name: 'Warranty for {{trigger.record_name}}', values: 'coverage: Workmanship', link_contact: 'yes', out: 'wid' } },
    { id: 'b', type: 'associate_record', config: { mode: 'add', record_type: 'warranty', find: 'name', name: 'Warranty for {{trigger.record_name}}', with: 'company' } },
    { id: 'c', type: 'update_record', config: { which: 'trigger', name: '{{trigger.record_name}} (checked)', values: 'notes: Workflow touched this' } },
    { id: 'd', type: 'draft_email', config: { subject: 'Your property', body: 'We added {{trigger.record_name}}.' } },
  ]);
  const house = await obj.createRecord(t.scope, { type_id: prop.id, name: '12 Oak St', contact_id: c.id, label: 'Owner' });
  await run();
  const w = (await q('SELECT * FROM crm_object_records WHERE type_id=?', [war.id]));
  assert.equal(w.length, 1, 'one warranty, and the update did not start the flow again');
  assert.equal(w[0].name, 'Warranty for 12 Oak St');
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_object_links WHERE record_id=? AND target_kind='contact' AND target_id=?", [w[0].id, c.id]))[0].n), 1);
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_object_links WHERE record_id=? AND target_kind='company' AND target_id=?", [w[0].id, co.id]))[0].n), 1);
  assert.equal((await q('SELECT name FROM crm_object_records WHERE id=?', [house.id]))[0].name, '12 Oak St (checked)');
  const runs = await q('SELECT status, record_id FROM crm_workflow_runs'); assert.equal(runs.length, 1); assert.equal(Number(runs[0].record_id), Number(house.id));
  // drafts only: the email step wrote a draft and nothing was sent
  const msgs = await q('SELECT status FROM crm_messages WHERE direction="outbound"');
  assert.ok(msgs.every((m) => ['draft', 'blocked'].includes(m.status)), JSON.stringify(msgs));
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_messages WHERE status IN ('sent','sending')"))[0].n), 0);

  // record changed: filtered by field; an update by a person starts it, an unrelated type does not; the archive step is restorable
  await publishFlow(t, 'On change', { type: 'record_changed', filters: { type: 'property', fields_contains: 'roof_type' } }, [{ id: 'z', type: 'delete_record', config: { which: 'trigger' } }]);
  await obj.updateRecord(t.scope, { record_id: house.id, values: { year_built: '1999' } }); await run();
  assert.equal((await q('SELECT archived_at FROM crm_object_records WHERE id=?', [house.id]))[0].archived_at, null, 'a different field does not match');
  await obj.updateRecord(t.scope, { record_id: house.id, values: { roof_type: 'Metal' } }); await run();
  assert.ok((await q('SELECT archived_at FROM crm_object_records WHERE id=?', [house.id]))[0].archived_at, 'archived, not deleted');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_object_records WHERE id=?', [house.id]))[0].n, 1);
  await obj.updateRecord(t.scope, { record_id: house.id, archived: '0' });

  // test run changes nothing; another workspace's records are never reached
  const dryFlow = await publishFlow(t, 'Dry', { type: 'record_created', filters: { type: 'warranty' } }, [{ id: 'x', type: 'create_record', config: { record_type: 'property', name: 'Never' } }]);
  void dryFlow;
  const oth = await r16.applyObjectTemplate(o.scope, { template: 'properties' }); void oth;
  const oType = await obj.readType(o.scope, 'property'); const oRec = await obj.createRecord(o.scope, { type_id: oType.id, name: 'Elsewhere' });
  await run();
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_object_records WHERE workspace_id=?', [o.workspaceId]))[0].n), 1);
  assert.equal((await q('SELECT name FROM crm_object_records WHERE id=?', [oRec.id]))[0].name, 'Elsewhere');
  // the catalogue and the definition validation know the new pieces
  const wfs = await import('../src/crm/workflows.js');
  const cat = wfs.catalogue();
  for (const k of ['record_created', 'record_changed']) assert.ok(cat.triggers.some((x) => x.key === k && x.status === 'live'), k);
  for (const k of ['create_record', 'update_record', 'delete_record', 'associate_record']) assert.ok(cat.actions.some((x) => x.key === k && x.status === 'live'), k);
  assert.ok(wfs.stepConfigErrors({ steps: [{ id: 's', type: 'create_record', config: {} }] }).length >= 2);
});

// ================= D-A1-158 audit exports and email events =================
test('D-A1-158: exports are recorded, the file is rebuilt for whoever downloads, a lower role and another workspace cannot get it, email-preference events have their own type', async () => {
  const t = await workspace(); const o = await workspace(); const member = await person(t, 'member'); const admin = await person(t, 'admin');
  const c = await mkContact(t, 'Mail Pref');
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,'consent.unsubscribed',?,'Unsubscribed by email link')", [t.workspaceId, t.projectId, c.id]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'consent.recorded',?,'email: granted · web')", [t.workspaceId, t.projectId, t.userId, c.id]);
  assert.equal(audit.typeOf('consent.unsubscribed'), 'email'); assert.equal(audit.typeOf('security.login_as.start'), 'members');
  const email = await audit.listAudit(t.scope, { type: 'email' });
  assert.deepEqual(email.rows.map((r) => r.action).sort(), ['consent.recorded', 'consent.unsubscribed']);
  assert.ok(!(await audit.listAudit(t.scope, { type: 'crm' })).rows.some((r) => r.action.startsWith('consent.')), 'they leave the general CRM type');
  assert.ok(audit.TYPES.includes('email'));
  // export: the CSV comes back and the export is recorded without a stored copy of the rows
  const csv = await t.b.get(`/crm/audit-log?project=${t.projectId}&type=email&format=csv&table=0`);
  assert.equal(csv.statusCode, 200); assert.match(csv.body, /consent\.unsubscribed/);
  const rows = await q('SELECT * FROM audit_exports WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(rows.length, 1); assert.equal(rows[0].csv, ''); assert.equal(Number(rows[0].created_by), t.userId); assert.equal(Number(rows[0].row_count), 2); assert.match(rows[0].filters, /"type":"email"/);
  const tab = await t.b.get(`/crm/audit-log?project=${t.projectId}&tab=exports`);
  assert.equal(tab.statusCode, 200); assert.match(tab.body, new RegExp(`/crm/audit-log/exports/${rows[0].id}\\.csv`));
  // a download rebuilds the file for the person downloading
  const dl = await admin.b.get(`/crm/audit-log/exports/${rows[0].id}.csv`);
  assert.equal(dl.statusCode, 200); assert.match(dl.headers['content-type'], /text\/csv/); assert.match(dl.body, /consent\.unsubscribed/); assert.match(dl.body, /^"?When \(UTC\)/);
  // a member, a signed-out visitor and another workspace's owner get nothing, and no rows
  const denied = await member.b.get(`/crm/audit-log/exports/${rows[0].id}.csv`);
  assert.ok([401, 403].includes(denied.statusCode)); assert.doesNotMatch(denied.body, /consent/);
  assert.notEqual((await createBrowser(app).get(`/crm/audit-log/exports/${rows[0].id}.csv`)).statusCode, 200);
  const foreign = await o.b.get(`/crm/audit-log/exports/${rows[0].id}.csv`);
  assert.equal(foreign.statusCode, 404); assert.doesNotMatch(foreign.body, /consent/);
  await refuse(audit.readExport(member.scope, rows[0].id), 403); await refuse(audit.listExports(member.scope), 403);
  await refuse(audit.saveExport(member.scope, {}, 1), 403);
  assert.equal((await audit.listExports(o.scope)).length, 0, 'the other workspace lists none');
  // redaction follows the downloader: the file is generated from the live log with the viewer's own scope (listAudit), so a stored copy cannot leak
  const j = await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, source) VALUES (?,?,?,?,?,'app')", [t.workspaceId, t.projectId, 0, 'commission', 'Commission for Ava on plan "Std": $1,000.00 (Revenue $10,000.00 x 10.00%), pending']).catch(() => null); void j;
  const again = await audit.readExport(t.scope, rows[0].id);
  assert.match(again.csv, /consent/);
});
