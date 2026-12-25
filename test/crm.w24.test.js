// test/crm.w24.test.js — W2.4 (GHL parity: WhatsApp templates, scheduled and rich sends, forms, usernames, Messenger and Instagram DMs and quick
// replies, text opt-out line, DNS records at Cloudflare, email dashboard and revenue attribution, snapshots carrying WhatsApp templates). Needs
// MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.w24.test.js. Meta and Cloudflare are fake fetches that
// record every request; the webhook signatures are the real HMAC checks. Every name, number and address is a fixture.
// Each feature is checked three ways: it works, another workspace (and another project of the same workspace) cannot reach it, and a login limited
// to "my contacts and deals only" (crm.assigned_only) sees only its own contacts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { tenant as agencyTenant } from './agency.helpers.js';

process.env.CRM_WHATSAPP_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { signSession, hashPassword } = await import('../src/auth.js');
const msg = await import('../src/crm/messaging.js');
const store = await import('../src/crm/store.js');
const WA = await import('../src/crm/whatsapp.js');
const W = await import('../src/crm/wa-w24.js');
const DM = await import('../src/social/dm-w24.js');
const hooks = await import('../src/social/hooks.js');
const S = await import('../src/crm/sender-w24.js');
const snaps = await import('../src/agency/snapshots.js');
const team = await import('../src/field/team.js');

let app; const calls = []; let answers = [];
const fakeHttp = async (url, init = {}) => {
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ url: String(url), method: init.method || 'GET', body });
  const u = String(url);
  if (/\/\d+\?fields=/.test(u)) return { ok: true, status: 200, json: async () => ({ display_phone_number: '+1 859-555-0100', verified_name: 'Acme Roofing', quality_rating: 'GREEN' }) };
  const a = answers.length ? answers.shift() : null;
  if (a) return { ok: !a.error, status: a.error ? 400 : 200, json: async () => a };
  if (/message_templates$/.test(u)) return { ok: true, status: 200, json: async () => ({ id: '555000111', status: 'PENDING', category: 'UTILITY' }) };
  if (/\/flows$/.test(u)) return { ok: true, status: 200, json: async () => ({ id: '777000222', validation_errors: [] }) };
  if (/api\.cloudflare\.com/.test(u)) return cloudflare(u, init, body);
  if (/\/me\/messages$/.test(u)) return { ok: true, status: 200, json: async () => ({ message_id: 'm_OUT', recipient_id: 'U1' }) };
  return { ok: true, status: 200, json: async () => ({ messages: [{ id: `wamid.OUT${calls.length}` }] }) };
};
let cfRecords = []; // records "at" the fake DNS host
function cloudflare(u, init, body) {
  const res = (result) => ({ ok: true, status: 200, json: async () => ({ success: true, result }) });
  if (/\/zones\/[a-f0-9]{32}$/.test(u)) return res({ id: 'z', name: 'roof.example' });
  if ((init.method || 'GET') === 'GET') { const name = new URL(u).searchParams.get('name'); return res(cfRecords.filter((r) => r.name === name)); }
  cfRecords.push({ ...body, id: `r${cfRecords.length}` }); return res({ id: 'new' });
}
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); WA.setHttp(fakeHttp); S.setHttp(fakeHttp); });
after(async () => { WA.setHttp(null); S.setHttp(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); calls.length = 0; answers = []; cfRecords = []; Object.assign(config.crm, { whatsappEnabled: true, sendEnabled: true, waAdvanced: false, waMmLite: false, socialDm: false, dnsAutosetup: false }); });

let seq = 0;
const url = (t, tool, extra = '') => `/crm/${tool}?format=json&project=${t.projectId}${extra}`;
const must = async (t, tool, payload) => { const r = await t.post(url(t, tool), payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
const scopeOf = (t) => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId, role: 'owner' });
async function owner(name = 'owner') { seq += 1; return agencyTenant(app, `${name}${seq}@w24.test`); }
async function secondProject(t) { seq += 1; const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `w24b-${seq}.example`]); return { ...t, projectId: Number(p.insertId) }; }
async function addUser(t, role, name, permissions = null) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), role]);
  const id = Number(r.insertId);
  if (permissions) { const fr = await team.createRole(scopeOf(t), { name: `Role ${seq}`, permissions }); await team.setUserRole(scopeOf(t), { user_id: id, role_id: fr.id }); }
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: id, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { userId: id, workspaceId: t.workspaceId, projectId: t.projectId, role, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id, role }, post: (u, payload = {}) => b.post(u, payload, { accept: 'application/json' }), get: (u) => b.get(u, { accept: 'application/json' }) };
}
const CREDS = { phone_number_id: '123456789012345', waba_id: '987654321098765', access_token: 'EAAB.test-token-0123456789abcdef', app_secret: 'appsecretappsecret1234' };
const sign = (raw) => `sha256=${crypto.createHmac('sha256', CREDS.app_secret).update(raw).digest('hex')}`;
async function connect(t) { const r = await t.post(`/settings/whatsapp/connect?project=${t.projectId}`, CREDS); assert.equal(r.statusCode, 200, r.body); return r.json(); }
async function liveSwitch(t) {
  await q('INSERT INTO crm_phone_switches (workspace_id, whatsapp_live) VALUES (?,1) ON DUPLICATE KEY UPDATE whatsapp_live=1', [t.workspaceId]);
  await q("INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz) VALUES (?,'00:00','00:00','America/New_York') ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00'", [t.workspaceId]);
}
const waMessage = (m, { contact = { profile: { name: 'Pat Lee' }, wa_id: '15025550123' } } = {}) => ({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: CREDS.phone_number_id }, contacts: [contact], messages: [{ timestamp: String(Math.floor(Date.now() / 1000)), ...m }] } }] }] });
async function waHook(token, payload) {
  const raw = JSON.stringify(payload);
  return app.inject({ method: 'POST', url: `/hooks/whatsapp/${token}`, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(raw) }, payload: raw });
}
// A live WhatsApp project with one contact who wrote first (so the 24-hour window is open) and gave consent.
async function waProject(name = 'wa') {
  const t = await owner(name);
  const { hook_token } = await connect(t); await liveSwitch(t);
  await waHook(hook_token, waMessage({ from: '15025550123', id: 'wamid.IN0', type: 'text', text: { body: 'Hello' } }));
  const c = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  await msg.setConsent(scopeOf(t), { contact_id: c.id, channel: 'whatsapp', status: 'granted', source: 'Signed form' });
  calls.length = 0;
  return { t, contact: c, hook: hook_token };
}
const tpl = (t, over = {}) => q("INSERT INTO crm_whatsapp_templates (workspace_id, project_id, name, language, category, body, status, spec_json) VALUES (?,?,?,?,?,?,?,?)",
  [t.workspaceId, t.projectId, over.name || 'order_update', 'en_US', over.category || 'utility', over.body || 'Hi {{1}}, your visit is {{2}}. Reply with questions.', over.status || 'approved', JSON.stringify(over.spec || { header: { format: 'none' }, examples: ['Sam', 'Monday'], footer: '', buttons: [] })]);
const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const listen = (t, type) => q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published',?,?)", [t.workspaceId, t.projectId, `Listen ${type}`, JSON.stringify({ trigger: { type, config: {} }, steps: [] }), type]); // an event is only recorded when a published workflow listens for it
const localWhen = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 16);

// ---------------------------------------------------------------------------------------------------------- templates
test('template settings and the Send tab load for the selected project', async () => {
  const t = await secondProject(await owner());
  const templates = await t.b.get(`/crm/whatsapp-templates?project=${t.projectId}`);
  assert.equal(templates.statusCode, 200);
  const settingsHref = templates.body.match(/href="([^"\n]+)"[^>]*>WhatsApp settings<\/a>/)?.[1];
  assert.equal(settingsHref, `/settings/whatsapp?project=${t.projectId}`);
  const settings = await t.get(settingsHref);
  assert.equal(settings.statusCode, 200);
  assert.equal(settings.json().current.id, t.projectId);

  const send = await t.get(url(t, 'whatsapp-templates', '&tab=send'));
  assert.equal(send.statusCode, 200);
  assert.equal(send.json().state, 'ok');
  assert.deepEqual(send.json().extra.libraryFiles, []);
});

test('templates: write, edit, submit to Meta (flag), review states, clone; the same project only; owner or admin only', async () => {
  const t = await owner(); const o = await owner('other');
  const form = { action: 'save-template', name: 'order_update', language: 'en_US', category: 'marketing', body: 'Hi {{1}}, your visit is {{2}}. Reply with questions.', examples: 'Sam\nMonday', footer: 'Central Roof', button_1_type: 'quick_reply', button_1_text: 'Yes' };
  const saved = await must(t, 'whatsapp-templates', form);
  assert.equal(saved.status, 'draft');
  const row = await one('SELECT * FROM crm_whatsapp_templates WHERE id=?', [saved.id]);
  assert.deepEqual(JSON.parse(row.spec_json).buttons.map((b) => b.text), ['Yes', 'Stop promotions'], 'a marketing template gets the opt-out button');
  const bad = await t.post(url(t, 'whatsapp-templates'), { ...form, name: 'dup', body: 'Hi {{1}}{{2}} there', examples: 'a\nb' });
  assert.equal(bad.statusCode, 400); assert.match(bad.body, /next to each other/);
  assert.equal((await t.post(url(t, 'whatsapp-templates'), form)).statusCode, 409, 'the same name and language twice');
  // flag off: nothing goes to Meta
  await connect(t); calls.length = 0;
  const off = await t.post(url(t, 'whatsapp-templates'), { action: 'submit-template', template_id: saved.id });
  assert.equal(off.statusCode, 409); assert.match(off.body, /CRM_WA_ADVANCED/); assert.equal(calls.length, 0);
  config.crm.waAdvanced = true;
  const sub = await must(t, 'whatsapp-templates', { action: 'submit-template', template_id: saved.id });
  assert.deepEqual([sub.status, sub.remote_id], ['pending', '555000111']);
  const post = calls.find((c) => /message_templates$/.test(c.url));
  assert.deepEqual([post.body.name, post.body.category, post.body.components.map((c) => c.type)], ['order_update', 'MARKETING', ['BODY', 'FOOTER', 'BUTTONS']]);
  assert.equal(post.body.components[0].example.body_text[0][0], 'Sam');
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { ...form, template_id: saved.id })).statusCode, 409, 'locked while Meta reviews it');
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'submit-template', template_id: saved.id })).statusCode, 409, 'already with Meta');
  // Meta rejected it: edit and resubmit goes to the SAME remote template
  await q("UPDATE crm_whatsapp_templates SET status='rejected', rejected_reason='Variable too close' WHERE id=?", [saved.id]);
  const edit = await must(t, 'whatsapp-templates', { ...form, template_id: saved.id, body: 'Hi {{1}}, we will visit on {{2}}. Reply with questions.' });
  assert.deepEqual([edit.status, edit.needs_submit], ['draft', true]);
  calls.length = 0; answers.push({ id: '555000111', success: true });
  await must(t, 'whatsapp-templates', { action: 'submit-template', template_id: saved.id });
  assert.match(calls[0].url, /\/555000111$/);
  // the page lists it with its state
  assert.match(JSON.stringify((await t.get(url(t, 'whatsapp-templates'))).json().extra.templates), /order_update/);
  // clone: a new draft; a translation keeps its own language
  const c1 = await must(t, 'whatsapp-templates', { action: 'clone-template', template_id: saved.id });
  assert.deepEqual([c1.name, c1.status], ['order_update_copy', 'draft']);
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'clone-template', template_id: saved.id })).statusCode, 409);
  const c2 = await must(t, 'whatsapp-templates', { action: 'clone-template', template_id: saved.id, name: 'order_update', language: 'es' });
  assert.equal(c2.language, 'es');
  assert.equal(Number((await one('SELECT cloned_from FROM crm_whatsapp_templates WHERE id=?', [c2.id])).cloned_from), saved.id);
  // isolation
  assert.equal((await o.post(url(o, 'whatsapp-templates'), { action: 'submit-template', template_id: saved.id })).statusCode, 404, 'another workspace');
  assert.equal((await o.post(url(o, 'whatsapp-templates'), { action: 'delete-template', template_id: saved.id })).statusCode, 404);
  const p2 = await secondProject(t);
  assert.equal((await t.post(url(p2, 'whatsapp-templates'), { action: 'clone-template', template_id: saved.id })).statusCode, 404, 'another project of the same workspace');
  assert.equal((await t.get(url(p2, 'whatsapp-templates'))).json().extra.templates.length, 0);
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  assert.equal((await rep.post(url(rep, 'whatsapp-templates'), form)).statusCode, 403, 'not an owner or admin');
  // a draft can be removed; one with Meta cannot
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'delete-template', template_id: c1.id })).statusCode, 200);
  await q("UPDATE crm_whatsapp_templates SET status='approved' WHERE id=?", [saved.id]);
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'delete-template', template_id: saved.id })).statusCode, 409);
});

test('tracked-link button: it must be one of this project\'s links, and a send carries the contact so the tap counts for that person', async () => {
  const { t, contact } = await waProject('tl');
  await q("INSERT INTO crm_trigger_links (workspace_id, project_id, code, name, target_url) VALUES (?,?,'abcdef0123','Pay link','https://pay.example.com')", [t.workspaceId, t.projectId]);
  const o = await owner('tlo'); await q("INSERT INTO crm_trigger_links (workspace_id, project_id, code, name, target_url) VALUES (?,?,'0123456789','Theirs','https://x.example.com')", [o.workspaceId, o.projectId]);
  const form = { action: 'save-template', name: 'pay_now', category: 'utility', body: 'Hi {{1}}, your invoice is ready. Tap below to pay it.', examples: 'Sam' };
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { ...form, button_1_type: 'trigger_link', button_1_text: 'Pay', button_1_link: '0123456789' })).statusCode, 400, 'another project\'s link');
  const saved = await must(t, 'whatsapp-templates', { ...form, button_1_type: 'trigger_link', button_1_text: 'Pay', button_1_link: 'abcdef0123' });
  await q("UPDATE crm_whatsapp_templates SET status='approved' WHERE id=?", [saved.id]);
  const sched = await must(t, 'whatsapp-templates', { action: 'schedule-template', contact_id: contact.id, template: 'pay_now:en_US', variables: 'Pat', send_at: localWhen(1) });
  const out = await W.runScheduled(t.workspaceId, t.projectId, sched.id);
  assert.equal(out.status, 'sent', JSON.stringify(out));
  const sent = calls.find((c) => /\/messages$/.test(c.url)).body;
  const btn = sent.template.components.find((c) => c.type === 'button');
  const sites = await import('../src/crm/sites.js');
  assert.equal(btn.parameters[0].text, sites.contactKey('abcdef0123', contact.id));
  // the click that follows is a trigger_link_clicked event for THAT contact
  await listen(t, 'trigger_link_clicked');
  await sites.clickLink('abcdef0123', btn.parameters[0].text, 'visitor-1');
  const ev = await one("SELECT contact_id FROM crm_workflow_events WHERE workspace_id=? AND event_type='trigger_link_clicked'", [t.workspaceId]);
  assert.equal(Number(ev.contact_id), Number(contact.id));
});

// ---------------------------------------------------------------------------------------------------------- scheduled template send
test('scheduled template send: queued for its time, runs through the same gates, can be canceled; people only schedule for contacts they may see', async () => {
  const { t, contact } = await waProject('sch');
  await tpl(t);
  const bad = await t.post(url(t, 'whatsapp-templates'), { action: 'schedule-template', contact_id: contact.id, template: 'order_update:en_US', send_at: localWhen(-2) });
  assert.equal(bad.statusCode, 400); assert.match(bad.body, /passed/);
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'schedule-template', contact_id: contact.id, template: 'nope:en_US', send_at: localWhen(1) })).statusCode, 400, 'only an approved template');
  const s = await must(t, 'whatsapp-templates', { action: 'schedule-template', contact_id: contact.id, template: 'order_update:en_US', variables: 'Pat\nMonday', send_at: localWhen(1) });
  const row = await one('SELECT * FROM crm_wa_scheduled WHERE id=?', [s.id]);
  assert.equal(row.status, 'scheduled');
  const job = await one("SELECT run_after, state FROM jobs WHERE type='crm_wa_scheduled_send' AND workspace_id=?", [t.workspaceId]);
  assert.ok(job && new Date(job.run_after).getTime() > Date.now() + 3600000, 'the job waits for the time');
  assert.equal(calls.length, 0, 'nothing sent yet');
  // another workspace cannot cancel it
  const o = await owner('scho');
  assert.equal((await o.post(url(o, 'whatsapp-templates'), { action: 'cancel-scheduled', id: s.id })).statusCode, 404);
  // the time comes: it goes out as the template with its variables, once
  const first = await W.runScheduled(t.workspaceId, t.projectId, s.id);
  assert.equal(first.status, 'sent', JSON.stringify(first));
  const sent = calls.find((c) => /\/messages$/.test(c.url)).body;
  assert.deepEqual([sent.type, sent.to, sent.template.name, sent.template.components[0].parameters.map((p) => p.text)], ['template', '15025550123', 'order_update', ['Pat', 'Monday']]);
  assert.deepEqual(await W.runScheduled(t.workspaceId, t.projectId, s.id), { skipped: true }, 'never twice');
  assert.equal((await one('SELECT status FROM crm_wa_scheduled WHERE id=?', [s.id])).status, 'sent');
  // a closed gate is recorded, not thrown: consent revoked at send time
  const s2 = await must(t, 'whatsapp-templates', { action: 'schedule-template', contact_id: contact.id, template: 'order_update:en_US', variables: 'Pat\nTuesday', send_at: localWhen(2) });
  await msg.setConsent(scopeOf(t), { contact_id: contact.id, channel: 'whatsapp', status: 'revoked', source: 'Replied STOP' });
  const blocked = await W.runScheduled(t.workspaceId, t.projectId, s2.id);
  assert.equal(blocked.status, 'blocked');
  const r2 = await one('SELECT status, reason, message_id FROM crm_wa_scheduled WHERE id=?', [s2.id]);
  assert.equal(r2.status, 'blocked'); assert.ok(r2.reason.length > 3 && r2.message_id);
  // cancel before the time
  const s3 = await must(t, 'whatsapp-templates', { action: 'schedule-template', contact_id: contact.id, template: 'order_update:en_US', variables: 'Pat\nFriday', send_at: localWhen(3) });
  await must(t, 'whatsapp-templates', { action: 'cancel-scheduled', id: s3.id });
  assert.deepEqual(await W.runScheduled(t.workspaceId, t.projectId, s3.id), { skipped: true });
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'cancel-scheduled', id: s3.id })).statusCode, 409, 'already canceled');
  // the list and an assigned-only login
  assert.equal((await t.get(url(t, 'whatsapp-templates', '&tab=scheduled'))).json().extra.scheduled.length, 3);
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  await assert.rejects(W.scheduleTemplate(rep.scope, { contact_id: contact.id, template: 'order_update:en_US', variables: 'a\nb', send_at: localWhen(1) }), /Contact not found/, 'a contact that is not theirs');
  assert.equal((await rep.get(url(rep, 'whatsapp-templates', '&tab=scheduled'))).json().extra.scheduled.length, 0, 'and they do not see the list');
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.userId, contact.id]);
  assert.ok((await W.scheduleTemplate(rep.scope, { contact_id: contact.id, template: 'order_update:en_US', variables: 'a\nb', send_at: localWhen(1) })).id, 'their own contact');
});

test('workflow WhatsApp step: an approved template at a set time, and reply buttons that each start their own workflow', async () => {
  const { t, contact } = await waProject('wf');
  await tpl(t);
  const steps = await import('../src/crm/phone/steps.js');
  const { tx } = store;
  const run = { workspace_id: t.workspaceId, project_id: t.projectId };
  const step = (cfg) => ({ type: 'whatsapp', config: cfg });
  const exec = (cfg) => tx((db) => steps.runPhoneStep(db, scopeOf(t), run, step(cfg), contact, { dry: false, next: null, parseDef: () => ({}) }));
  const later = await exec({ template: 'order_update:en_US', variables: 'Pat\nMonday', send_at: localWhen(1) });
  assert.match(later.detail, /scheduled for/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_wa_scheduled WHERE workspace_id=? AND source='workflow' AND status='scheduled'", [t.workspaceId])).n), 1);
  const now = await exec({ template: 'order_update:en_US', variables: 'Pat\nMonday' });
  assert.match(now.detail, /drafted/);
  const draft = await one("SELECT wa_template, wa_payload FROM crm_messages WHERE workspace_id=? AND direction='outbound' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.equal(draft.wa_template, 'order_update:en_US');
  assert.equal(JSON.parse(draft.wa_payload).components[0].parameters[1].text, 'Monday');
  const unapproved = await exec({ template: 'nope:en_US' });
  assert.match(unapproved.detail, /not approved/);
  assert.match((await exec({ interactive_buttons: 'Yes\nNo', body: 'Ready?' })).detail, /off on this server/, 'reply buttons wait for the flag');
  config.crm.waAdvanced = true;
  assert.match((await exec({ interactive_buttons: 'Yes\nNo', body: 'Ready?' })).detail, /reply buttons drafted/);
  const bt = JSON.parse((await one("SELECT wa_payload FROM crm_messages WHERE workspace_id=? AND direction='outbound' ORDER BY id DESC LIMIT 1", [t.workspaceId])).wa_payload);
  assert.deepEqual(bt.interactive.buttons.map((b) => b.id), ['yes', 'no']);
  assert.equal(steps.PHONE_REQUIRED.whatsapp, undefined, 'a step may carry a template or buttons instead of a message');
});

// ---------------------------------------------------------------------------------------------------------- media and interactive sends
test('rich sends: media with captions and interactive messages are off until the flag, then go to Meta once the gates allow; foreign contacts are refused', async () => {
  const { t, contact } = await waProject('rich');
  const media = { action: 'send-media', contact_id: contact.id, kind: 'video', link: 'https://files.example.com/roof.mp4', caption: 'Your roof' };
  const off = await t.post(url(t, 'whatsapp-templates'), media);
  assert.equal(off.statusCode, 409); assert.match(off.body, /CRM_WA_ADVANCED/); assert.equal(calls.length, 0);
  config.crm.waAdvanced = true;
  const r = await must(t, 'whatsapp-templates', media);
  assert.equal(r.status, 'sent', JSON.stringify(r));
  const body = calls.find((c) => /\/messages$/.test(c.url)).body;
  assert.deepEqual([body.type, body.video.link, body.video.caption], ['video', 'https://files.example.com/roof.mp4', 'Your roof']);
  const buttons = await must(t, 'whatsapp-templates', { action: 'send-interactive', contact_id: contact.id, kind: 'buttons', body: 'Ready for the visit?', buttons: 'Yes\nNo' });
  assert.equal(buttons.status, 'sent');
  assert.equal(calls.filter((c) => /\/messages$/.test(c.url)).at(-1).body.interactive.action.buttons[1].reply.title, 'No');
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'send-interactive', contact_id: contact.id, kind: 'flow', body: 'Fill in', flow_id: '999999' })).statusCode, 400, 'a form that is not published');
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { ...media, link: 'http://insecure.example.com/a.mp4' })).statusCode, 400);
  // a closed gate holds the message with its reason (consent revoked)
  await msg.setConsent(scopeOf(t), { contact_id: contact.id, channel: 'whatsapp', status: 'revoked', source: 'Replied STOP' });
  const held = await must(t, 'whatsapp-templates', media);
  assert.equal(held.status, 'blocked'); assert.ok(held.reason);
  // another workspace cannot send to this contact
  const o = await owner('richo');
  assert.equal((await o.post(url(o, 'whatsapp-templates'), media)).statusCode, 404);
  // the stored draft keeps its payload for the send gate
  const row = await one("SELECT wa_payload FROM crm_messages WHERE workspace_id=? AND direction='outbound' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.equal(JSON.parse(row.wa_payload).media.kind, 'video');
});

// ---------------------------------------------------------------------------------------------------------- forms (flows), replies, opt-out button, usernames
test('forms: saved, published to Meta, sent, and the answers that come back are stored and raise Customer replied', async () => {
  const { t, contact, hook } = await waProject('flow');
  const f = await must(t, 'whatsapp-templates', { action: 'save-flow', name: 'Quote request', cta: 'Open form', fields: 'Your name:text\nEmail:email' });
  config.crm.waAdvanced = false;
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'publish-flow', flow_row_id: f.id })).statusCode, 409);
  config.crm.waAdvanced = true;
  const pub = await must(t, 'whatsapp-templates', { action: 'publish-flow', flow_row_id: f.id });
  assert.equal(pub.flow_id, '777000222');
  const posted = calls.find((c) => /\/flows$/.test(c.url)).body;
  assert.deepEqual([posted.name, posted.publish, JSON.parse(posted.flow_json).screens[0].layout.children[0].children.length], ['Quote request', true, 3]);
  const sent = await must(t, 'whatsapp-templates', { action: 'send-interactive', contact_id: contact.id, kind: 'flow', body: 'Tell us about the job', flow_id: pub.flow_id });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  const flowMsg = calls.filter((c) => /\/messages$/.test(c.url)).at(-1).body.interactive;
  const token = flowMsg.action.parameters.flow_token;
  assert.match(token, new RegExp(`^rh${f.id}\\.`));
  await listen(t, 'customer_replied');
  const answer = waMessage({ from: '15025550123', id: 'wamid.FLOW1', type: 'interactive', interactive: { type: 'nfm_reply', nfm_reply: { response_json: JSON.stringify({ flow_token: token, your_name: 'Pat Lee', email: 'pat@example.com' }) } } });
  assert.equal((await waHook(hook, answer)).statusCode, 200);
  assert.equal((await waHook(hook, answer)).statusCode, 200, 'Meta retries are harmless');
  const subs = (await t.get(url(t, 'whatsapp-templates', '&tab=flows'))).json().extra.submissions;
  assert.equal(subs.length, 1); assert.deepEqual(subs[0].answers, { your_name: 'Pat Lee', email: 'pat@example.com' });
  const ev = await one("SELECT payload FROM crm_workflow_events WHERE workspace_id=? AND event_type='customer_replied' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.equal(pj(ev.payload).reply_kind, 'flow');
  // another project / workspace do not see the answers or the form
  const p2 = await secondProject(t);
  assert.equal((await t.get(url(p2, 'whatsapp-templates', '&tab=flows'))).json().extra.submissions.length, 0);
  const o = await owner('flowo');
  assert.equal((await o.post(url(o, 'whatsapp-templates'), { action: 'publish-flow', flow_row_id: f.id })).statusCode, 404);
  // an assigned-only login does not see another person's answers
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  assert.equal((await rep.get(url(rep, 'whatsapp-templates', '&tab=flows'))).json().extra.submissions.length, 0);
});

test('reply buttons and the opt-out button: a tap raises Customer replied with its button id; the opt-out payload turns do-not-disturb on', async () => {
  const { t, contact, hook } = await waProject('btn');
  await listen(t, 'customer_replied');
  await waHook(hook, waMessage({ from: '15025550123', id: 'wamid.B1', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Yes' } } }));
  let ev = await one("SELECT payload FROM crm_workflow_events WHERE workspace_id=? AND event_type='customer_replied' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.deepEqual([pj(ev.payload).button_id, pj(ev.payload).channel], ['yes', 'whatsapp']);
  assert.equal((await one("SELECT status FROM crm_consent WHERE contact_id=? AND channel='whatsapp'", [contact.id])).status, 'granted');
  const wf = await import('../src/crm/workflows.js');
  assert.ok(wf.TRIGGER_FILTERS.customer_replied.includes('button_id'), 'a workflow can start on one button');
  await waHook(hook, waMessage({ from: '15025550123', id: 'wamid.B2', type: 'button', button: { payload: 'rh_optout', text: 'Stop promotions' } }));
  const c = await one("SELECT status, suppressed FROM crm_consent WHERE contact_id=? AND channel='whatsapp'", [contact.id]);
  assert.deepEqual([c.status, Number(c.suppressed)], ['revoked', 1]);
});

test('usernames: a sender with no phone number gets a contact and a thread when the flag is on, and can be answered by user id; nothing else', async () => {
  const { t, hook } = await waProject('user');
  const nameless = waMessage({ from_user_id: 'US.ENT.123', id: 'wamid.U1', type: 'text', text: { body: 'Hi, quote please' } }, { contact: { profile: { name: 'Sam Roe', username: 'sam.roe' }, user_id: 'US.ENT.123' } });
  const off = await waHook(hook, nameless);
  assert.equal(off.json().ignored, 1, 'ignored while the flag is off');
  config.crm.waAdvanced = true;
  assert.equal((await waHook(hook, nameless)).json().received, 1);
  const id = await one('SELECT * FROM crm_wa_identities WHERE workspace_id=?', [t.workspaceId]);
  assert.deepEqual([id.user_id, id.username], ['US.ENT.123', 'sam.roe']);
  const list = (await t.get(url(t, 'whatsapp-templates', '&tab=usernames'))).json().extra.identities;
  assert.equal(list.length, 1); assert.equal(list[0].username, 'sam.roe');
  const sent = await must(t, 'whatsapp-templates', { action: 'send-username', contact_id: id.contact_id, body: 'Happy to help. What is the address?' });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  const body = calls.filter((c) => /\/messages$/.test(c.url)).at(-1).body;
  assert.deepEqual([body.recipient, body.to, body.text.body], ['US.ENT.123', undefined, 'Happy to help. What is the address?']);
  // a second message from the same id lands on the same contact; a phone-sharing sender also records the id
  await waHook(hook, waMessage({ from_user_id: 'US.ENT.123', id: 'wamid.U2', type: 'text', text: { body: 'again' } }, { contact: { profile: { name: 'Sam Roe', username: 'sam.roe' }, user_id: 'US.ENT.123' } }));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=? AND name=?', [t.workspaceId, 'Sam Roe'])).n), 1);
  await waHook(hook, waMessage({ from: '15025550199', from_user_id: 'US.ENT.999', id: 'wamid.U3', type: 'text', text: { body: 'with phone' } }, { contact: { profile: { name: 'Lee Poe' }, wa_id: '15025550199', user_id: 'US.ENT.999' } }));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_wa_identities WHERE workspace_id=?', [t.workspaceId])).n), 2);
  // no identity, no send; another workspace never reaches it
  const noId = await one("SELECT id FROM crm_contacts WHERE workspace_id=? AND phone='+15025550123'", [t.workspaceId]);
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'send-username', contact_id: noId.id, body: 'x' })).statusCode, 400);
  const o = await owner('usero');
  assert.equal((await o.post(url(o, 'whatsapp-templates'), { action: 'send-username', contact_id: id.contact_id, body: 'x' })).statusCode, 404);
  config.crm.waAdvanced = false;
  assert.equal((await t.post(url(t, 'whatsapp-templates'), { action: 'send-username', contact_id: id.contact_id, body: 'x' })).statusCode, 409);
});

// ---------------------------------------------------------------------------------------------------------- snapshots
test('snapshots carry WhatsApp template definitions as drafts: never approved, never the Meta id, tracked-link buttons dropped', async () => {
  const t = await owner('snap'); const o = await owner('snapo');
  await tpl(t, { name: 'order_update', status: 'approved', spec: { header: { format: 'none' }, examples: ['Sam', 'Monday'], footer: 'Central Roof', buttons: [{ type: 'trigger_link', text: 'Pay', link_code: 'abcdef0123', url: 'https://x/l/abcdef0123?k={{1}}' }, { type: 'quick_reply', text: 'Yes' }] } });
  await q("UPDATE crm_whatsapp_templates SET remote_id='555' WHERE workspace_id=?", [t.workspaceId]);
  const built = await snaps.buildPayload(t.workspaceId, t.projectId, ['templates']);
  const exported = built.payload.sections.templates.crm_whatsapp_templates;
  assert.equal(exported.length, 1);
  assert.equal(JSON.stringify(exported).includes('555'), false, 'the Meta id does not travel');
  const res = await snaps.applyPayload(built.payload, { workspaceId: o.workspaceId, projectId: o.projectId, sections: ['templates'] });
  assert.equal(res.created.crm_whatsapp_templates, 1);
  assert.ok(res.warnings.some((w) => /tracked-link button was left out/.test(w)));
  const row = await one('SELECT * FROM crm_whatsapp_templates WHERE workspace_id=?', [o.workspaceId]);
  assert.deepEqual([row.name, row.status, row.remote_id], ['order_update', 'draft', '']);
  assert.deepEqual(JSON.parse(row.spec_json).buttons.map((b) => b.text), ['Yes']);
  assert.equal(Number(row.project_id), o.projectId);
  const again = await snaps.applyPayload(built.payload, { workspaceId: o.workspaceId, projectId: o.projectId, sections: ['templates'] });
  assert.equal(again.skipped.crm_whatsapp_templates, 1, 'loading twice does not duplicate');
});

// ---------------------------------------------------------------------------------------------------------- Messenger and Instagram
async function dmProject(name = 'dm') {
  const t = await owner(name);
  const hook = await hooks.createHook(scopeOf(t), { kind: 'meta', name: 'Meta', appSecret: CREDS.app_secret });
  return { t, token: hook.token };
}
const pageDm = (mid, text, extra = {}) => ({ object: 'page', entry: [{ id: 'PAGE1', messaging: [{ sender: { id: 'U1' }, recipient: { id: 'PAGE1' }, timestamp: Date.now(), message: { mid, text, ...extra } }] }] });
async function socialHook(token, payload) {
  const raw = JSON.stringify(payload);
  return app.inject({ method: 'POST', url: `/hooks/social/${token}`, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(raw) }, payload: raw });
}

test('Messenger and Instagram DMs: off by default, then signed messages become a contact and a thread once; quick replies are tap events', async () => {
  const { t, token } = await dmProject();
  const off = await socialHook(token, pageDm('m1', 'Hi there'));
  assert.equal(off.statusCode, 200); assert.equal(off.json().messages, 0);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_conversations WHERE workspace_id=? AND channel='fb'", [t.workspaceId])).n), 0, 'nothing stored while the flag is off');
  config.crm.socialDm = true;
  await listen(t, 'customer_replied');
  const bad = await app.inject({ method: 'POST', url: `/hooks/social/${token}`, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + 'f'.repeat(64) }, payload: JSON.stringify(pageDm('m2', 'x')) });
  assert.equal(bad.statusCode, 403, 'a wrong signature');
  assert.equal((await socialHook(token, pageDm('m2', 'Can you fix a leak?'))).json().messages, 1);
  assert.equal((await socialHook(token, pageDm('m2', 'Can you fix a leak?'))).json().messages, 0, 'a retry is harmless');
  const conv = await one("SELECT * FROM crm_conversations WHERE workspace_id=? AND channel='fb'", [t.workspaceId]);
  assert.ok(conv); assert.equal(conv.last_preview, 'Can you fix a leak?');
  const contact = await one('SELECT name, source FROM crm_contacts WHERE id=?', [conv.contact_id]);
  assert.deepEqual([contact.name, contact.source], ['Messenger contact', 'facebook']);
  await socialHook(token, pageDm('m3', 'Yes', { quick_reply: { payload: 'yes' } }));
  const ev = await one("SELECT payload FROM crm_workflow_events WHERE workspace_id=? AND event_type='customer_replied' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.deepEqual([pj(ev.payload).channel, pj(ev.payload).button_id], ['fb', 'yes']);
  // our own echo and the page itself are never inbound
  assert.equal((await socialHook(token, pageDm('m4', 'echo', { is_echo: true }))).json().messages, 0);
  const ig = { object: 'instagram', entry: [{ id: 'IG1', messaging: [{ sender: { id: 'S9' }, recipient: { id: 'IG1' }, timestamp: Date.now(), message: { mid: 'i1', text: 'dm from insta' } }] }] };
  assert.equal((await socialHook(token, ig)).json().messages, 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_conversations WHERE workspace_id=? AND channel='ig'", [t.workspaceId])).n), 1);
  // the list, the thread and the inbox filter
  const page = (await t.get(url(t, 'social-dm'))).json().extra;
  assert.equal(page.threads.length, 2);
  const open = (await t.get(url(t, 'social-dm', `&conversation=${conv.id}`))).json().extra.open;
  assert.deepEqual([open.open, open.messages.length], [true, 2]);
  const inbox = (await t.get(`/crm/conversations?format=json&project=${t.projectId}&channel=fb&filter=all`)).json();
  assert.match(JSON.stringify(inbox.extra.conversations), /Messenger contact/); // the thread's preview is its newest message (the quick-reply tap), so match the contact
  assert.doesNotMatch(JSON.stringify(inbox.extra.conversations), /Instagram contact/, 'the fb filter leaves the Instagram thread out');
  // the general composer points to the DM page instead of drafting an email-shaped reply
  const draft = await msg.saveDraft(scopeOf(t), { conversation_id: conv.id, body: 'x' }).catch((e) => e);
  assert.match(String(draft.message), /Social messages/);
});

test('DM replies: held until the flag, sending and a Page are all on; quick-reply sets; the 24-hour window; failures are recorded', async () => {
  const { t, token } = await dmProject('dmr');
  config.crm.socialDm = true;
  await socialHook(token, pageDm('m1', 'Hello'));
  const conv = await one("SELECT * FROM crm_conversations WHERE workspace_id=? AND channel='fb'", [t.workspaceId]);
  const set = await must(t, 'social-dm', { action: 'save-quick-reply', name: 'Book it', prompt: 'Want a free estimate?', options: 'Yes please\nNot now|later' });
  const sets = (await t.get(url(t, 'social-dm'))).json().extra.sets;
  assert.deepEqual(sets[0].options.map((o) => [o.title, o.payload]), [['Yes please', 'yes_please'], ['Not now', 'later']]);
  assert.equal((await t.post(url(t, 'social-dm'), { action: 'save-quick-reply', name: 'Book it', prompt: 'x', options: 'a' })).statusCode, 409);
  // no Page connected: held with the reason
  const held = await DM.reply(scopeOf(t), { conversation_id: conv.id, body: 'Sure', quick_reply_id: set.id }, { http: fakeHttp, token: '' });
  assert.equal(held.status, 'blocked'); assert.match(held.reason, /Connect a Facebook Page/);
  // all gates open: goes to Meta with the buttons
  const sent = await DM.reply(scopeOf(t), { conversation_id: conv.id, body: '', quick_reply_id: set.id }, { http: fakeHttp, token: 'PAGE-TOKEN' });
  assert.deepEqual([sent.status, sent.sent], ['sent', true]);
  const call = calls.find((c) => /\/me\/messages$/.test(c.url));
  assert.deepEqual([call.body.recipient.id, call.body.messaging_type, call.body.message.text, call.body.message.quick_replies.map((x) => x.payload)], ['U1', 'RESPONSE', 'Want a free estimate?', ['yes_please', 'later']]);
  // sending off holds it; a closed window holds it; a Meta error is recorded
  config.crm.sendEnabled = false;
  assert.match((await DM.reply(scopeOf(t), { conversation_id: conv.id, body: 'x' }, { http: fakeHttp, token: 'T' })).reason, /CRM_SEND_ENABLED/);
  config.crm.sendEnabled = true;
  await q("UPDATE crm_social_dm_links SET last_inbound_at=DATE_SUB(NOW(), INTERVAL 30 HOUR) WHERE workspace_id=?", [t.workspaceId]);
  assert.match((await DM.reply(scopeOf(t), { conversation_id: conv.id, body: 'late' }, { http: fakeHttp, token: 'T' })).reason, /24-hour/);
  await q("UPDATE crm_social_dm_links SET last_inbound_at=NOW() WHERE workspace_id=?", [t.workspaceId]);
  answers.push({ error: { message: 'Invalid OAuth token' } });
  const failed = await DM.reply(scopeOf(t), { conversation_id: conv.id, body: 'again' }, { http: fakeHttp, token: 'T' });
  assert.equal(failed.status, 'failed'); assert.match(failed.reason, /Invalid OAuth/);
  assert.equal((await one("SELECT status FROM crm_messages WHERE id=?", [failed.id])).status, 'failed');
  config.crm.socialDm = false;
  assert.match((await t.post(url(t, 'social-dm'), { action: 'reply', conversation_id: conv.id, body: 'x' })).body, /CRM_SOCIAL_DM/);
  // quick-reply sets and threads are per project and per workspace; only owners and admins edit sets
  const p2 = await secondProject(t);
  assert.equal((await t.get(url(p2, 'social-dm'))).json().extra.sets.length, 0);
  assert.equal((await t.get(url(p2, 'social-dm'))).json().extra.threads.length, 0);
  assert.equal((await t.get(url(p2, 'social-dm', `&conversation=${conv.id}`))).json().extra.open, null);
  const o = await owner('dmro');
  assert.equal((await o.post(url(o, 'social-dm'), { action: 'delete-quick-reply', quick_reply_id: set.id })).statusCode, 404);
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  assert.equal((await rep.post(url(rep, 'social-dm'), { action: 'save-quick-reply', name: 'x', prompt: 'y', options: 'z' })).statusCode, 403);
  assert.equal((await rep.get(url(rep, 'social-dm'))).json().extra.threads.length, 0, 'an assigned-only login sees only its own contacts\' threads');
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.userId, conv.contact_id]);
  assert.equal((await rep.get(url(rep, 'social-dm'))).json().extra.threads.length, 1);
});

// ---------------------------------------------------------------------------------------------------------- text opt-out line
test('text opt-out line: settings are owner or admin only; an SMS goes out with the sender name and the STOP line, and the stored message stays as written', async () => {
  const t = await owner('sms');
  const P = await import('../src/crm/phone/store.js');
  const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');
  const { saveProjectConnection } = await import('../src/connections.js');
  const fakes = new Map();
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token })); return fakes.get(creds.auth_token); });
  config.crm.twilioEnabled = true;
  try {
    const s = scopeOf(t);
    await saveProjectConnection(t.workspaceId, t.projectId, 'twilio', { account_sid: `AC${'a'.repeat(32)}`, auth_token: 'tok-w24' });
    await q("INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz) VALUES (?,'00:00','00:00','America/New_York') ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00'", [t.workspaceId]);
    const num = await P.addNumber(s, { e164: '(502) 555-0100', label: 'Main' });
    await P.updateNumber(s, { number_id: num.id, route: 'forward', forward_to: '+15025559999' });
    await P.saveSwitches(s, { sms_live: 1, voice_live: 1, whatsapp_live: 1 });
    const c = await store.createContactTx(s, { name: 'Pat Lee', phone: '(502) 555-0123' });
    await msg.setConsent(s, { contact_id: c.id, channel: 'sms', status: 'granted', source: 'Signed form' });
    const conv = await msg.openConversation(s, { contact_id: c.id, channel: 'sms' });
    const send = async (body) => { const d = await msg.saveDraft(s, { conversation_id: conv.id, body }); const r = await msg.requestSend(s, { message_id: d.id }); return { ...r, draft: d.id }; };
    const bodies = () => fakes.get('tok-w24').log.filter((l) => l.name === 'sendMessage').map((l) => l.args.body);
    assert.equal((await t.post(url(t, 'sender-setup'), { action: 'save-sms', enabled: '1', optout_text: 'Go away' })).statusCode, 400, 'the line has to say STOP');
    const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view']);
    assert.equal((await rep.post(url(rep, 'sender-setup'), { action: 'save-sms', enabled: '1' })).statusCode, 403);
    const plain = await send('Your estimate is ready.');
    assert.equal(plain.status, 'sent', JSON.stringify(plain));
    assert.deepEqual(bodies(), ['Your estimate is ready.'], 'off by default: the text goes out as written');
    await must(t, 'sender-setup', { action: 'save-sms', enabled: '1', sender_name: 'Central Roof', optout_text: 'Reply STOP to opt out.', first_only: '1' });
    const second = await send('Crew arrives Monday.');
    assert.equal(second.status, 'sent');
    assert.equal(bodies().at(-1), 'Central Roof: Crew arrives Monday.', 'first-text-only: the contact already had a text, so no opt-out line');
    await must(t, 'sender-setup', { action: 'save-sms', enabled: '1', sender_name: 'Central Roof', optout_text: 'Reply STOP to opt out.' });
    const third = await send('See you then.');
    assert.equal(bodies().at(-1), 'Central Roof: See you then.\nReply STOP to opt out.');
    assert.equal((await one('SELECT body FROM crm_messages WHERE id=?', [third.draft])).body, 'See you then.', 'the stored message is what the person wrote');
    const own = await send('Reply STOP to end texts.');
    assert.equal(bodies().at(-1), 'Central Roof: Reply STOP to end texts.', 'no second STOP line');
    // the setting belongs to one workspace
    const o = await owner('smso');
    assert.equal((await o.get(url(o, 'sender-setup', '&tab=sms'))).json().extra.sms.enabled, 0);
    void own;
  } finally { config.crm.twilioEnabled = false; setProviderFactory(null); }
});

// ---------------------------------------------------------------------------------------------------------- DNS records
test('DNS auto-setup: off by default, connects with a verified token, creates only the missing records, never edits an existing one', async () => {
  const t = await owner('dns');
  await q("INSERT INTO crm_sending_domains (workspace_id, project_id, domain, tracking_host, dkim_selector, dkim_value, dkim_kind, spf_include) VALUES (?,?,?,?,?,?,?,?)", [t.workspaceId, t.projectId, 'mail.roof.example', 'track.mail.roof.example', 'k1', 'k1.dkim.provider.example', 'cname', 'spf.provider.example']);
  const dom = await one('SELECT id FROM crm_sending_domains WHERE workspace_id=?', [t.workspaceId]);
  const conn = { action: 'save-dns', api_token: 'cf-token-0123456789abcdefghij', zone_id: 'a'.repeat(32) };
  const off = await t.post(url(t, 'sender-setup'), conn);
  assert.equal(off.statusCode, 409); assert.match(off.body, /CRM_DNS_AUTOSETUP/);
  config.crm.dnsAutosetup = true;
  await must(t, 'sender-setup', conn);
  const status = (await t.get(url(t, 'sender-setup'))).json().extra.dns;
  assert.deepEqual([status.connected, status.zone_name, status.zone_id], [true, 'roof.example', '…aaaa']);
  const stored = await one('SELECT secret FROM crm_dns_connections WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(String(stored.secret).includes('cf-token-0123456789'), false, 'the token is sealed');
  assert.equal(JSON.stringify((await t.get(url(t, 'sender-setup'))).json()).includes('cf-token-0123456789'), false, 'and never shown');
  // an SPF record that already exists with different content is a conflict, left alone
  cfRecords.push({ type: 'TXT', name: 'mail.roof.example', content: '"v=spf1 include:other.example ~all"', id: 'old' });
  const r = await must(t, 'sender-setup', { action: 'push-dns', domain_id: dom.id });
  const by = Object.fromEntries(r.results.map((x) => [x.key, x.state]));
  assert.deepEqual(by, { spf: 'conflict', dkim: 'created', dmarc: 'created', tracking: 'created' });
  assert.equal(cfRecords.find((x) => x.id === 'old').content, '"v=spf1 include:other.example ~all"', 'the existing record is untouched');
  assert.deepEqual(cfRecords.filter((x) => x.id !== 'old').map((x) => [x.type, x.name]).sort(), [['CNAME', 'k1._domainkey.mail.roof.example'], ['CNAME', 'track.mail.roof.example'], ['TXT', '_dmarc.mail.roof.example']]);
  // run again: everything is "exists", nothing duplicates
  const again = await must(t, 'sender-setup', { action: 'push-dns', domain_id: dom.id });
  assert.equal(again.created, 0);
  assert.equal(cfRecords.length, 4);
  // a domain outside the connected zone is skipped
  await q("INSERT INTO crm_sending_domains (workspace_id, project_id, domain) VALUES (?,?,?)", [t.workspaceId, t.projectId, 'other.example']);
  const d2 = await one("SELECT id FROM crm_sending_domains WHERE domain='other.example'");
  const skip = await must(t, 'sender-setup', { action: 'push-dns', domain_id: d2.id });
  assert.ok(skip.results.every((x) => x.state === 'skipped'));
  // isolation and permissions
  const o = await owner('dnso');
  assert.equal((await o.post(url(o, 'sender-setup'), { action: 'push-dns', domain_id: dom.id })).statusCode, 400, 'another workspace has no DNS host connected');
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view']);
  assert.equal((await rep.post(url(rep, 'sender-setup'), { action: 'push-dns', domain_id: dom.id })).statusCode, 403);
  await must(t, 'sender-setup', { action: 'remove-dns' });
  assert.equal((await t.post(url(t, 'sender-setup'), { action: 'push-dns', domain_id: dom.id })).statusCode, 400);
});

// ---------------------------------------------------------------------------------------------------------- email dashboard and revenue
async function emailRow(t, contact, { campaign = null, source = '', subject = 'Hello', sentAt, opened = false, clicked = false, bounce = '' }) {
  const conv = await msg.openConversation(scopeOf(t), { contact_id: contact.id, channel: 'email' });
  const r = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, sent_at, campaign_id, source_type, source_name, open_count, opened_at, click_count, clicked_at, bounce_type) VALUES (?,?,?,'email','outbound',?,?,'body','sent',?,?,?,?,?,?,?,?,?)",
    [t.workspaceId, t.projectId, conv.id, contact.email, subject, sentAt, campaign, source ? 'workflow' : '', source, opened ? 1 : 0, opened ? sentAt : null, clicked ? 2 : 0, clicked ? sentAt : null, bounce]);
  return Number(r.insertId);
}
const ago = (days, hours = 0) => new Date(Date.now() - days * 86400000 - hours * 3600000).toISOString().slice(0, 19).replace('T', ' ');

test('email dashboard: bulk, workflow and one-to-one email in one view with a source filter, a range, top emails, a CSV; revenue follows the chosen rule; scoped by project, workspace and assigned-only', async () => {
  const t = await owner('dash');
  const mk = async (name, email, extra = {}) => { const c = await store.createContactTx(scopeOf(t), { name, email }); if (extra.owner) await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [extra.owner, c.id]); return { ...c, email }; };
  const amy = await mk('Amy Adams', 'amy@example.com'); const bob = await mk('Bob Brown', 'bob@example.com'); const cy = await mk('Cy Clark', 'cy@example.com');
  const camp = await q("INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, status, body) VALUES (?,?,'Spring offer','email','draft','Spring offer body')", [t.workspaceId, t.projectId]);
  await emailRow(t, amy, { campaign: camp.insertId, subject: 'Spring', sentAt: ago(3), opened: true, clicked: true });
  await emailRow(t, bob, { campaign: camp.insertId, subject: 'Spring', sentAt: ago(3), opened: true });
  await emailRow(t, cy, { campaign: camp.insertId, subject: 'Spring', sentAt: ago(3), bounce: 'hard' });
  await emailRow(t, amy, { source: 'Estimate follow-up', subject: 'Following up', sentAt: ago(2), opened: true });
  await emailRow(t, bob, { subject: 'One to one', sentAt: ago(1) });
  await emailRow(t, bob, { subject: 'Too old', sentAt: ago(200) });
  const all = (await t.get(url(t, 'email-dashboard'))).json().extra.data;
  assert.deepEqual([all.totals.sent, all.totals.opened, all.totals.clicked, all.totals.bounced, all.totals.delivered], [5, 3, 1, 1, 4]);
  assert.deepEqual(Object.fromEntries(all.by_source.map((r) => [r.kind, r.sent])), { campaign: 3, workflow: 1, other: 1 });
  assert.equal(all.top[0].label, 'Spring offer', 'ranked by clicks, then opens');
  assert.equal(all.days.reduce((a, d) => a + d.sent, 0), 5);
  const wf = (await t.get(url(t, 'email-dashboard', '&source=workflow'))).json().extra.data;
  assert.deepEqual([wf.totals.sent, wf.top[0].label], [1, 'Estimate follow-up']);
  assert.equal((await t.get(url(t, 'email-dashboard', '&days=365'))).json().extra.data.totals.sent, 6, 'the longer range includes the old one');
  assert.equal((await t.get(url(t, 'email-dashboard', `&from=${ago(1).slice(0, 10)}&to=${ago(1).slice(0, 10)}`))).json().extra.data.totals.sent, 1);
  // CSV download
  const dl = await t.b.get(`/crm/export/email-dashboard.csv?project=${t.projectId}&days=30`);
  assert.equal(dl.statusCode, 200); assert.match(dl.headers['content-type'], /text\/csv/);
  assert.ok(dl.body.startsWith('source,name,sent,'));
  assert.ok([302, 401].includes((await app.inject({ method: 'GET', url: `/crm/export/email-dashboard.csv?project=${t.projectId}` })).statusCode), 'signed out: sent to sign in');
  // revenue: Amy clicked 3 days ago and paid an order yesterday; Bob only opened and paid an invoice; Cy never got a usable email
  await q("INSERT INTO crm_orders (workspace_id, project_id, number, contact_id, source, status, total_cents, request_key, paid_at) VALUES (?,?,?,?, 'link','paid',45000,?,?)", [t.workspaceId, t.projectId, 'O-1', amy.id, crypto.randomUUID(), ago(1)]);
  await q("INSERT INTO crm_orders (workspace_id, project_id, number, contact_id, source, status, total_cents, request_key, paid_at) VALUES (?,?,?,?, 'link','pending',99900,?,?)", [t.workspaceId, t.projectId, 'O-2', amy.id, crypto.randomUUID(), ago(1)]);
  await q("INSERT INTO crm_orders (workspace_id, project_id, number, contact_id, source, status, total_cents, request_key, paid_at) VALUES (?,?,?,?, 'link','paid',12000,?,?)", [t.workspaceId, t.projectId, 'O-3', cy.id, crypto.randomUUID(), ago(1)]);
  const doc = await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, title, public_token) VALUES (?,?,'invoice','INV-1','sent',?,'Roof',?)", [t.workspaceId, t.projectId, bob.id, crypto.randomBytes(16).toString('hex')]);
  await q("INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, received_on, request_key) VALUES (?,?,?,?,'check',?,?)", [t.workspaceId, t.projectId, doc.insertId, 30000, ago(0).slice(0, 10), crypto.randomUUID()]);
  await q("INSERT INTO crm_orders (workspace_id, project_id, number, contact_id, document_id, source, status, total_cents, request_key, paid_at) VALUES (?,?,?,?,?, 'link','paid',30000,?,?)", [t.workspaceId, t.projectId, 'O-4', bob.id, doc.insertId, crypto.randomUUID(), ago(0)]); // the same sale as Bob's invoice payment: counted once
  const click = (await t.get(url(t, 'email-dashboard', '&tab=revenue&mode=click&window=7'))).json().extra.money;
  assert.deepEqual([click.attributed_cents, click.attributed, click.unattributed_cents, click.unattributed], [45000, 1, 42000, 2]);
  assert.equal(click.rows[0].label, 'Spring offer');
  const open = (await t.get(url(t, 'email-dashboard', '&tab=revenue&mode=open&window=7'))).json().extra.money;
  assert.equal(open.attributed_cents, 75000, 'with "open or click" Bob\'s invoice payment follows his open');
  const short = (await t.get(url(t, 'email-dashboard', '&tab=revenue&mode=click&window=1'))).json().extra.money;
  assert.equal(short.attributed, 0, 'a click 3 days before is outside a 1-day window');
  // isolation: another workspace and another project see nothing of it
  const o = await owner('dasho');
  assert.equal((await o.get(url(o, 'email-dashboard', '&tab=revenue'))).json().extra.money.total_cents, 0);
  assert.equal((await o.get(url(o, 'email-dashboard'))).json().extra.data.totals.sent, 0);
  const p2 = await secondProject(t);
  assert.equal((await t.get(url(p2, 'email-dashboard'))).json().extra.data.totals.sent, 0);
  // an assigned-only login sees only its own contacts' email and payments
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  assert.equal((await rep.get(url(rep, 'email-dashboard'))).json().extra.data.totals.sent, 0);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.userId, amy.id]);
  assert.equal((await rep.get(url(rep, 'email-dashboard'))).json().extra.data.totals.sent, 2, 'only Amy\'s two emails');
  assert.equal((await rep.get(url(rep, 'email-dashboard', '&tab=revenue'))).json().extra.money.total_cents, 45000);
  // bad input is a plain 400
  assert.equal((await t.get(url(t, 'email-dashboard', '&from=2026-11-02&to=2026-11-01'))).statusCode, 400);
});
