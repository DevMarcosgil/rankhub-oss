// GHL parity lane 12 (migrations 294-297) against a real database: bounces and the send gate, the bounce pause, warmup, sending
// domains, address checks, campaign scheduling / batches / A-B / pause / cancel / resend / UTM / spintax, countdown timers and
// their public routes, brand boards and the design-kits API, affiliates end to end, and workspace isolation.
// The email transport is a fake: no socket is ever opened.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const out = await import('../src/crm/email-out.js');
const health = await import('../src/crm/email-health.js');
const run = await import('../src/crm/campaign-run.js');
const aff = await import('../src/crm/affiliates.js');
const crm = await import('../src/crm/store.js');
const { logParsed } = await import('../src/crm/email-in.js');

let app; let sent = []; let nextFail = null;
const fake = async (m) => { if (nextFail) { const r = nextFail; nextFail = null; return { sent: false, reason: r }; } sent.push(m); return { sent: true, response: '250 ok FAKE' }; };
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { out.setTransport(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); sent = []; nextFail = null; out.setTransport(fake, { configured: true }); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
const emailOn = (t, extra = {}) => q(`INSERT INTO crm_workspace_settings (workspace_id, outbound_email, quiet_start, quiet_end, track_opens, sender_email) VALUES (?,1,'00:00','00:00',?,?)
  ON DUPLICATE KEY UPDATE outbound_email=1, quiet_start='00:00', quiet_end='00:00', track_opens=VALUES(track_opens), sender_email=VALUES(sender_email)`, [t.workspaceId, extra.track_opens ?? 0, extra.sender_email ?? 'office@roof.example']);
async function person(t, name, email) {
  const c = await t.must('contacts', { action: 'create', name, email });
  await t.must('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted', source: 'Test form' });
  return c;
}
async function draftFor(t, name, email, subject = 'Hello') {
  const c = await person(t, name, email);
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  const d = await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject, body: 'Hi {{contact.first_name}}' });
  return { contact: c, conv, draft: d };
}
const sendDraft = (t, x) => t.must('conversations', { action: 'send', conversation_id: x.conv.id, message_id: x.draft.id });
const consentOf = (cid) => one("SELECT suppressed, status, source FROM crm_consent WHERE contact_id=? AND channel='email'", [cid]);
const mysqlNow = (ms = 0) => new Date(Date.now() + ms).toISOString().slice(0, 19).replace('T', ' ');
async function campaign(t, n, { name = 'Fall check', subject = 'Gutters', extra = {} } = {}) {
  for (let i = 0; i < n; i++) await person(t, `Person ${i}`, `p${i}-${name.replace(/\W/g, '')}@rankhub-fixtures.com`);
  const k = await t.must('campaigns', { action: 'save-campaign', name, channel: 'email', subject, body: 'Hi {{contact.first_name}}', ...extra });
  return k;
}

// ------------------------------------------------------------------ bounces
test('a refused address is a hard bounce: recorded, the contact is suppressed, later sends are blocked; our own failures are not bounces', async () => {
  const a = await tenant('bounce-a@example.com'); const b = await tenant('bounce-b@example.com');
  await emailOn(a); await emailOn(b);
  const dead = await draftFor(a, 'Dead Address', 'dead@rankhub-fixtures.com');
  const sameInB = await draftFor(b, 'Dead Address', 'dead@rankhub-fixtures.com');
  nextFail = 'SMTP 535 after password authentication';
  assert.equal((await sendDraft(a, dead)).status, 'failed');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_email_bounces')).n), 0, 'a login failure is ours, not the address');
  assert.equal(Number((await consentOf(dead.contact.id)).suppressed), 0);
  const again = await a.must('conversations', { action: 'draft', conversation_id: dead.conv.id, subject: 'Again', body: 'x' });
  nextFail = 'SMTP 550 after recipient';
  assert.equal((await a.must('conversations', { action: 'send', conversation_id: dead.conv.id, message_id: again.id })).status, 'failed');
  const bo = await one('SELECT * FROM crm_email_bounces');
  assert.deepEqual([bo.kind, bo.address, bo.source, Number(bo.workspace_id)], ['hard', 'dead@rankhub-fixtures.com', 'smtp', a.workspaceId]);
  const m = await one('SELECT bounce_type FROM crm_messages WHERE id=?', [again.id]);
  assert.equal(m.bounce_type, 'hard');
  assert.equal(Number((await consentOf(dead.contact.id)).suppressed), 1, 'email do-not-disturb is on');
  const third = await a.must('conversations', { action: 'draft', conversation_id: dead.conv.id, subject: 'Third', body: 'x' });
  assert.match((await a.must('conversations', { action: 'send', conversation_id: dead.conv.id, message_id: third.id })).reason, /suppressed|consent/i);
  assert.equal(Number((await consentOf(sameInB.contact.id)).suppressed), 0, 'another workspace with the same address is untouched');
  assert.equal((await a.read('email-health', '&tab=bounces')).extra.bounces.length, 1);
  assert.equal((await b.read('email-health', '&tab=bounces')).extra.bounces.length, 0);
  assert.equal((await a.read('email-health', '&tab=suppression')).extra.suppressed.length, 1);
});
test('soft bounces turn hard on the third; the auto do-not-disturb switch can be off', async () => {
  const a = await tenant('soft-a@example.com'); await emailOn(a);
  const x = await draftFor(a, 'Full Box', 'full@rankhub-fixtures.com');
  for (let i = 0; i < 3; i++) {
    const d = i === 0 ? x.draft : await a.must('conversations', { action: 'draft', conversation_id: x.conv.id, subject: `s${i}`, body: 'x' });
    nextFail = 'SMTP 451 after recipient';
    await a.must('conversations', { action: 'send', conversation_id: x.conv.id, message_id: d.id });
    assert.equal(Number((await consentOf(x.contact.id)).suppressed), i === 2 ? 1 : 0, `after soft bounce ${i + 1}`);
  }
  assert.deepEqual((await q('SELECT kind FROM crm_email_bounces ORDER BY id')).map((r) => r.kind), ['soft', 'soft', 'hard']);
  const y = await draftFor(a, 'Keep Me', 'keep@rankhub-fixtures.com');
  await a.must('email-health', { action: 'save-health-settings', auto_dnd_on_bounce: '0' });
  nextFail = 'SMTP 550 after recipient';
  await sendDraft(a, y);
  assert.equal(Number((await consentOf(y.contact.id)).suppressed), 0, 'recorded but not suppressed');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_email_bounces WHERE address=?', ['keep@rankhub-fixtures.com'])).n), 1);
});
test('a bounce notice in the mailbox counts only when it quotes our full message id and the same address', async () => {
  const a = await tenant('dsn-a@example.com'); await emailOn(a);
  const x = await draftFor(a, 'Gone Away', 'gone@rankhub-fixtures.com');
  assert.equal((await sendDraft(a, x)).status, 'sent');
  const pmid = (await one('SELECT provider_message_id FROM crm_messages WHERE id=?', [x.draft.id])).provider_message_id;
  const notice = (rcpt, id) => ({ from: 'mailer-daemon@mx.example.net', subject: 'Undelivered Mail Returned to Sender', to: [], cc: [], deliveredTo: [], inReplyTo: [], references: [], autoSubmitted: true, messageId: '', text: `Final-Recipient: rfc822; ${rcpt}\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 User unknown\n\nMessage-ID: <${id}>` });
  const forged = await logParsed(notice('gone@rankhub-fixtures.com', `rh.${x.draft.id}.000000000000@roof.example`));
  assert.equal(forged.routed, false); assert.equal(Number((await consentOf(x.contact.id)).suppressed), 0, 'a guessed id does nothing');
  const wrongAddr = await logParsed(notice('someone-else@rankhub-fixtures.com', pmid));
  assert.equal(wrongAddr.routed, false);
  const real = await logParsed(notice('gone@rankhub-fixtures.com', pmid));
  assert.equal(real.routed, true); assert.equal(real.reason, 'bounce notice');
  assert.equal(Number((await consentOf(x.contact.id)).suppressed), 1);
  const bo = await one('SELECT source, kind, status_code FROM crm_email_bounces');
  assert.deepEqual([bo.source, bo.kind, bo.status_code], ['dsn', 'hard', '5.1.1']);
  assert.equal((await one('SELECT bounce_type FROM crm_messages WHERE id=?', [x.draft.id])).bounce_type, 'hard');
});

// ------------------------------------------------------------------ bounce pause, warmup, domains, address checks
test('bounce rate warns at 3 percent and pauses sending at 5 percent; clearing the pause lets mail out', async () => {
  const a = await tenant('pause-a@example.com'); await emailOn(a);
  const conv = await a.must('conversations', { action: 'open', contact_id: (await person(a, 'Filler', 'filler@rankhub-fixtures.com')).id, channel: 'email' });
  for (let i = 0; i < 60; i++) await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, sent_at) VALUES (?,?,?,'email','outbound','x@example.com','b','sent',?)", [a.workspaceId, a.projectId, conv.id, mysqlNow()]);
  const victims = [];
  for (let i = 0; i < 4; i++) victims.push(await draftFor(a, `Victim ${i}`, `victim${i}@rankhub-fixtures.com`));
  for (let i = 0; i < 3; i++) { nextFail = 'SMTP 550 after recipient'; await sendDraft(a, victims[i]); }
  let h = await health.deliverability(a.scope);
  assert.equal(h.stats.level, 'warn', `3 of 63 = ${h.stats.rate}%`); assert.equal(h.paused, false);
  nextFail = 'SMTP 550 after recipient'; await sendDraft(a, victims[3]);
  h = await health.deliverability(a.scope);
  assert.equal(h.paused, true); assert.equal(h.strikes, 1);
  assert.ok(new Date(h.suspended_until).getTime() > Date.now() + 23 * 3600000);
  const later = await draftFor(a, 'Later Person', 'later@rankhub-fixtures.com');
  const blocked = await sendDraft(a, later);
  assert.equal(blocked.status, 'blocked'); assert.match(blocked.reason, /Sending is paused/);
  assert.equal(sent.length, 0);
  assert.equal((await a.act('email-health', { action: 'clear-pause' })).statusCode, 200);
  assert.equal((await sendDraft(a, later)).status, 'sent');
});
test('warmup lowers the daily limit of a domain and never raises it', async () => {
  const a = await tenant('warm-a@example.com'); await emailOn(a);
  const dom = await a.must('email-health', { action: 'save-domain', domain: 'roof.example' });
  const w = await a.must('email-health', { action: 'start-warmup', domain_id: dom.id, plan: 'gentle' });
  assert.equal(w.first_day_limit, 20);
  const conv = await a.must('conversations', { action: 'open', contact_id: (await person(a, 'Filler', 'filler2@rankhub-fixtures.com')).id, channel: 'email' });
  for (let i = 0; i < 20; i++) await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, sent_at) VALUES (?,?,?,'email','outbound','x@example.com','b','sent',?)", [a.workspaceId, a.projectId, conv.id, mysqlNow()]);
  const x = await draftFor(a, 'Over Limit', 'over@rankhub-fixtures.com');
  const r = await sendDraft(a, x);
  assert.equal(r.status, 'queued'); assert.match(r.reason, /Warmup limit \(20 today, day 1\)/);
  await a.must('email-health', { action: 'stop-warmup', domain_id: dom.id });
  const r2 = await a.must('conversations', { action: 'send', conversation_id: x.conv.id, message_id: x.draft.id });
  assert.equal(r2.status, 'sent', 'with the ramp stopped the normal limit of 200 applies');
  assert.equal((await a.act('email-health', { action: 'start-warmup', domain_id: 99999 })).statusCode, 404);
});
test('sending domains: records, a DNS check against a fake resolver, isolation, and admin-only writes', async () => {
  const a = await tenant('dom-a@example.com'); const b = await tenant('dom-b@example.com');
  const dom = await a.must('email-health', { action: 'save-domain', domain: 'Mail.Roof.Example', tracking_host: 'track.mail.roof.example', dkim_selector: 'k1', dkim_value: 'v=DKIM1; p=ABC', spf_include: 'spf.provider.example' });
  assert.equal((await a.act('email-health', { action: 'save-domain', domain: 'Mail.Roof.Example' })).statusCode, 409, 'no duplicates');
  assert.equal((await a.act('email-health', { action: 'save-domain', domain: 'not a host' })).statusCode, 400);
  assert.equal((await a.act('email-health', { action: 'save-domain', domain: 'a.example', tracking_host: 'track.other.example' })).statusCode, 400, 'tracking host must sit under the domain');
  const page = await a.read('email-health', '&tab=domains');
  assert.deepEqual(page.extra.d.domains[0].records.map((r) => r.key), ['spf', 'dkim', 'dmarc', 'tracking', 'mx']);
  const res = { txt: async (n) => (n === 'mail.roof.example' ? [['v=spf1 include:spf.provider.example ~all']] : n === 'k1._domainkey.mail.roof.example' ? [['v=DKIM1; p=ABC']] : n === '_dmarc.mail.roof.example' ? [['v=DMARC1; p=none']] : []), cname: async () => [new URL((await import('../src/config.js')).config.appUrl).hostname], mx: async () => [{ exchange: 'mx.example', priority: 1 }] };
  const v = await health.verifyDomain(a.scope, dom.id, { resolver: res, tlsCheck: async () => 'valid' });
  assert.equal(v.status, 'verified'); assert.equal(v.tracking_tls, 'valid');
  assert.equal((await one('SELECT status FROM crm_sending_domains WHERE id=?', [dom.id])).status, 'verified');
  const bad = await health.verifyDomain(a.scope, dom.id, { resolver: { ...res, txt: async () => [] }, tlsCheck: async () => 'valid' });
  assert.equal(bad.status, 'failed');
  await assert.rejects(() => health.verifyDomain(b.scope, dom.id, { resolver: res }), /not found/);
  assert.equal((await b.read('email-health', '&tab=domains')).extra.d.domains.length, 0);
  assert.equal((await a.act('email-health', { action: 'delete-domain', domain_id: dom.id })).statusCode, 400, 'delete needs confirm');
  await a.must('email-health', { action: 'delete-domain', domain_id: dom.id, confirm: '1' });
});
test('address checks mark dead domains invalid and campaigns skip them', async () => {
  const a = await tenant('val-a@example.com');
  await person(a, 'Good Person', 'good@live-mail.com'); await person(a, 'Dead Person', 'dead@nomail-test.com');
  const r = await health.validateContacts(a.scope, {}, { resolveMx: async (d) => { if (d === 'nomail-test.com') { const e = new Error('x'); e.code = 'ENOTFOUND'; throw e; } return [{ exchange: 'mx', priority: 1 }]; } });
  assert.deepEqual([r.checked, r.valid, r.invalid], [2, 1, 1]);
  const k = await a.must('campaigns', { action: 'save-campaign', name: 'Check', channel: 'email', subject: 's', body: 'b' });
  const pv = (await a.read('campaigns', `&preview=${k.id}`)).extra.preview;
  assert.equal(pv.eligible, 1); assert.match(pv.rows.find((x) => x.eligibility === 'excluded').reason, /failed the email check/);
  assert.equal((await health.validationSummary(a.scope)).invalid, 1);
});

// ------------------------------------------------------------------ campaign run
const snapshot = (t, k) => t.must('campaigns', { action: 'snapshot', campaign_id: k.id, confirm: '1' });
const statuses = async (id) => Object.fromEntries((await q('SELECT status, COUNT(*) n FROM crm_messages WHERE campaign_id=? GROUP BY status', [id])).map((r) => [r.status, Number(r.n)]));
const deliverAll = async (t, id) => { for (const m of await q("SELECT id FROM crm_messages WHERE campaign_id=? AND status IN ('queued','draft') ORDER BY id", [id])) await out.deliver(t.workspaceId, m.id, { fromJob: true }); };

test('scheduling: refused while email is off; future time waits; batches release in steps; every message goes out once', async () => {
  const a = await tenant('run-a@example.com');
  const k = await campaign(a, 5); await snapshot(a, k);
  const off = await a.act('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'now', confirm: '1' });
  assert.equal(off.statusCode, 409); assert.match(off.body, /Outbound email is off/);
  await emailOn(a);
  assert.equal((await a.act('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'now' })).statusCode, 400, 'needs the confirm tick');
  assert.equal((await a.act('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'now', batch_size: '2', confirm: '1' })).statusCode, 400, 'a batch needs a gap');
  assert.equal((await a.act('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'schedule', scheduled_at: '2020-01-01T10:00', confirm: '1' })).statusCode, 400, 'past');
  const when = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 16);
  const s = await a.must('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'schedule', scheduled_at: when, batch_size: '2', batch_gap_min: '10', confirm: '1' });
  assert.equal(s.run_status, 'scheduled'); assert.deepEqual(await statuses(k.id), { draft: 5 }, 'nothing released yet');
  assert.equal((await a.act('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'now', confirm: '1' })).statusCode, 409, 'already scheduled');
  const row = await one('SELECT next_release_at FROM crm_campaigns WHERE id=?', [k.id]);
  let t0 = new Date(row.next_release_at.getTime ? row.next_release_at.getTime() : row.next_release_at);
  assert.equal((await run.releaseDue({ now: new Date(Date.now() + 3600000) })).released, 0, 'not due');
  t0 = new Date(t0.getTime() + 1000);
  assert.equal((await run.releaseCampaign(a.workspaceId, k.id, { now: t0 })).released, 2);
  assert.equal((await run.releaseCampaign(a.workspaceId, k.id, { now: t0 })).released, 0, 'the next batch waits 10 minutes');
  assert.equal((await run.releaseCampaign(a.workspaceId, k.id, { now: new Date(t0.getTime() + 11 * 60000) })).released, 2);
  const last = await run.releaseCampaign(a.workspaceId, k.id, { now: new Date(t0.getTime() + 22 * 60000) });
  assert.deepEqual([last.released, last.state], [1, 'done']);
  assert.deepEqual(await statuses(k.id), { queued: 5 });
  assert.equal(Number((await one("SELECT COUNT(*) n FROM jobs WHERE type='crm_email_send'")).n), 5);
  await deliverAll(a, k.id); await deliverAll(a, k.id);
  assert.equal(sent.length, 5, 'each person once'); assert.deepEqual(await statuses(k.id), { sent: 5 });
  const rep = await run.campaignReport(a.scope, k.id);
  assert.deepEqual([rep.sent, rep.delivered, rep.failed, rep.skipped, rep.run_status], [5, 5, 0, 0, 'done']);
});
test('send now with the gate open queues everything at once; pause holds mail, resume lets it go, cancel discards the rest', async () => {
  const a = await tenant('pause-run-a@example.com'); await emailOn(a);
  const k = await campaign(a, 3, { name: 'Now' }); await snapshot(a, k);
  const r = await a.must('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'now', batch_size: '1', batch_gap_min: '10', confirm: '1' });
  assert.equal(r.run_status, 'sending'); assert.deepEqual(await statuses(k.id), { queued: 1, draft: 2 });
  await a.must('campaigns', { action: 'pause-campaign', campaign_id: k.id });
  assert.equal((await a.act('campaigns', { action: 'pause-campaign', campaign_id: k.id })).statusCode, 409);
  const m = await one('SELECT id FROM crm_messages WHERE campaign_id=? ORDER BY id LIMIT 1', [k.id]);
  assert.equal((await out.deliver(a.workspaceId, m.id, { fromJob: true })).status, 'queued'); assert.equal(sent.length, 0);
  await a.must('campaigns', { action: 'resume-campaign', campaign_id: k.id });
  assert.equal((await out.deliver(a.workspaceId, m.id, { fromJob: true })).status, 'sent'); assert.equal(sent.length, 1);
  assert.equal((await a.act('campaigns', { action: 'cancel-campaign', campaign_id: k.id })).statusCode, 400, 'cancel needs confirm');
  const c = await a.must('campaigns', { action: 'cancel-campaign', campaign_id: k.id, confirm: '1' });
  assert.equal(c.discarded, 2);
  await deliverAll(a, k.id);
  assert.equal(sent.length, 1, 'cancelled mail never goes out'); assert.deepEqual(await statuses(k.id), { sent: 1, discarded: 2 });
});
test('A/B: the test group is split and sent first, the winner by opens goes to everyone else', async () => {
  const a = await tenant('ab-a@example.com'); await emailOn(a, { track_opens: 1 });
  const k = await campaign(a, 10, { name: 'AB', subject: 'Base' }); await snapshot(a, k);
  assert.equal((await a.act('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'now', ab_variants: 'only one', confirm: '1' })).statusCode, 400);
  const s = await a.must('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'now', ab_variants: 'Subject Alpha\nSubject Beta', ab_test_pct: '40', ab_wait_hours: '4', ab_winner_by: 'opens', confirm: '1' });
  assert.equal(s.test_count, 4); assert.equal(s.ab_state, 'testing');
  assert.deepEqual(await statuses(k.id), { queued: 4, draft: 6 });
  for (const m of await q('SELECT id FROM crm_messages WHERE campaign_id=? AND ab_variant IS NOT NULL ORDER BY id', [k.id])) await out.deliver(a.workspaceId, m.id, { fromJob: true });
  const test = await q("SELECT id, subject, ab_variant FROM crm_messages WHERE campaign_id=? AND ab_variant IS NOT NULL ORDER BY id", [k.id]);
  assert.deepEqual(test.map((m) => m.subject).sort(), ['Subject Alpha', 'Subject Alpha', 'Subject Beta', 'Subject Beta']);
  const beta = test.filter((m) => m.ab_variant === 1)[0];
  await q('UPDATE crm_messages SET open_count=1, opened_at=NOW() WHERE id=?', [beta.id]);
  const early = await run.releaseCampaign(a.workspaceId, k.id, { now: new Date(Date.now() + 3600000) });
  assert.equal(early.released, 0, 'still inside the 4 hour wait');
  const later = await run.releaseCampaign(a.workspaceId, k.id, { now: new Date(Date.now() + 5 * 3600000) });
  assert.equal(later.released, 6);
  const rest = await q('SELECT DISTINCT subject FROM crm_messages WHERE campaign_id=? AND ab_variant IS NOT NULL AND status=\'queued\'', [k.id]);
  assert.deepEqual(rest.map((r) => r.subject), ['Subject Beta']);
  const rep = await run.campaignReport(a.scope, k.id);
  assert.equal(rep.ab.winner, 1); assert.equal(rep.ab.variants[1].opens, 1);
});
test('resend to unopened targets only people who did not open; refuses when opens were not tracked', async () => {
  const a = await tenant('resend-a@example.com'); await emailOn(a, { track_opens: 1 });
  const k = await campaign(a, 4, { name: 'First' }); await snapshot(a, k);
  await a.must('campaigns', { action: 'schedule-campaign', campaign_id: k.id, mode: 'now', confirm: '1' });
  await deliverAll(a, k.id);
  const msgs = await q('SELECT id FROM crm_messages WHERE campaign_id=? ORDER BY id', [k.id]);
  await q('UPDATE crm_messages SET open_count=1 WHERE id IN (?,?)', [msgs[0].id, msgs[1].id]);
  const r = await a.must('campaigns', { action: 'resend-unopened', campaign_id: k.id, subject: 'Did you see this?' });
  assert.equal(r.unopened, 2);
  const pv = (await a.read('campaigns', `&preview=${r.id}`)).extra.preview;
  assert.equal(pv.eligible, 2); assert.equal(pv.campaign.resend_of_id, k.id);
  const b = await tenant('resend-b@example.com'); await emailOn(b, { track_opens: 0 });
  const k2 = await campaign(b, 2, { name: 'Untracked' }); await snapshot(b, k2);
  await b.must('campaigns', { action: 'schedule-campaign', campaign_id: k2.id, mode: 'now', confirm: '1' }); await deliverAll(b, k2.id);
  const no = await b.act('campaigns', { action: 'resend-unopened', campaign_id: k2.id });
  assert.equal(no.statusCode, 409); assert.match(no.body, /Open tracking was off/);
  assert.equal((await b.act('campaigns', { action: 'resend-unopened', campaign_id: k.id })).statusCode, 404, 'not another workspace\'s campaign');
});
test('UTM tags, text variations, the brand board and a countdown block all land in the prepared email', async () => {
  const a = await tenant('render-a@example.com'); await person(a, 'Pat Lee', 'pat@rankhub-fixtures.com');
  const board = await a.must('brand-boards', { action: 'save-board', title: 'Main', status: 'active', color_primary: '#aa0000', font_body: 'Georgia', button_radius: '12', logo_url: 'https://cdn.example/logo.png', logo_alt: 'Logo' });
  await a.must('brand-boards', { action: 'set-default-board', board_id: board.id });
  const timer = await a.must('countdown-timers', { action: 'save-timer', name: 'Sale', kind: 'fixed', ends_at: '2099-01-01T10:00' });
  const k = await a.must('campaigns', { action: 'save-campaign', name: 'Render', channel: 'email', subject: '{Hi|Hello} there', list_id: '' });
  await a.must('campaigns', { action: 'save-campaign-options', campaign_id: k.id, utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'spring', spintax: '1' });
  await a.must('campaigns', { action: 'set-blocks', campaign_id: k.id, blocks: JSON.stringify([{ type: 'text', text: '{Good morning|Good day} {{contact.first_name}}' }, { type: 'button', label: 'Book', url: 'https://example.com/book?x=1' }, { type: 'countdown', timer_id: timer.id, alt: 'Timer' }]) });
  await snapshot(a, k);
  const m = await one('SELECT subject, body, body_html, link_urls, click_token FROM crm_messages WHERE campaign_id=?', [k.id]);
  assert.match(m.subject, /^(Hi|Hello) there$/); assert.match(m.body, /(Good morning|Good day) Pat/);
  assert.deepEqual(JSON.parse(m.link_urls), ['https://example.com/book?x=1&utm_source=newsletter&utm_medium=email&utm_campaign=spring']);
  assert.match(m.body_html, /background:#aa0000/); assert.match(m.body_html, /border-radius:12px/); assert.match(m.body_html, /Georgia/); assert.match(m.body_html, /cdn\.example\/logo\.png/);
  const tk = (await one('SELECT token FROM crm_countdown_timers')).token;
  assert.ok(m.body_html.includes(`/cd/${tk}.gif?k=${m.click_token}`), 'the message token is the viewer key');
  const late = await a.act('campaigns', { action: 'save-campaign-options', campaign_id: k.id, utm_source: 'x' });
  assert.equal(late.statusCode, 409, 'options are fixed once drafts exist');
});
test('RSS campaign: the first check only remembers, new items make a draft, a failing feed is reported', async () => {
  const a = await tenant('rss-a@example.com'); await person(a, 'Reader', 'reader@rankhub-fixtures.com');
  const feed = (items) => `<?xml version="1.0"?><rss><channel><title>Blog</title>${items.map(([g, t]) => `<item><title>${t}</title><link>https://example.com/${g}</link><guid>${g}</guid><description>About ${t} &amp; more</description></item>`).join('')}</channel></rss>`;
  const f = await a.must('campaigns', { action: 'save-rss', name: 'Blog', feed_url: 'https://example.com/feed', subject: 'New: {title}' });
  assert.equal((await a.act('campaigns', { action: 'save-rss', name: 'Bad', feed_url: 'ftp://x', subject: 's' })).statusCode, 400);
  const scope = a.scope;
  assert.deepEqual(await run.runRss(scope, f.id, { fetchImpl: async () => feed([['one', 'First post']]) }).then((r) => [r.baseline, r.created]), [true, 0]);
  const r2 = await run.runRss(scope, f.id, { fetchImpl: async () => feed([['two', 'Second post'], ['one', 'First post']]) });
  assert.equal(r2.created, 1);
  const k = await one('SELECT subject, blocks, status FROM crm_campaigns WHERE id=?', [r2.campaign_id]);
  assert.equal(k.subject, 'New: Second post'); assert.equal(k.status, 'draft'); assert.match(k.blocks, /Second post/); assert.doesNotMatch(k.blocks, /First post/);
  assert.equal((await run.runRss(scope, f.id, { fetchImpl: async () => feed([['two', 'Second post'], ['one', 'First post']]) })).created, 0, 'seen items are not repeated');
  const err = await run.runRss(scope, f.id, { fetchImpl: async () => { throw new Error('The feed answered 500'); } });
  assert.match(err.error, /500/); assert.match((await one('SELECT last_error FROM crm_rss_campaigns WHERE id=?', [f.id])).last_error, /500/);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_messages WHERE campaign_id=?", [r2.campaign_id])).n), 0, 'a draft campaign has no messages and sent nothing');
});
test('AI draft needs the confirm tick and a configured key; with a fake it returns text and saves nothing', async () => {
  const a = await tenant('ai-a@example.com');
  assert.equal((await a.act('campaigns', { action: 'draft-email-copy', brief: 'Fall gutter cleaning reminder' })).statusCode, 400);
  const real = run.aiDeps.configured; run.aiDeps.configured = async () => false;
  const off = await a.act('campaigns', { action: 'draft-email-copy', brief: 'Fall gutter cleaning reminder', confirm: '1' });
  assert.equal(off.statusCode, 409); assert.match(off.body, /ANTHROPIC_API_KEY/);
  const realCall = run.aiDeps.call; run.aiDeps.configured = async () => true;
  let seen = '';
  run.aiDeps.call = async ({ system, prompt }) => { seen = `${system}\n${prompt}`; return '{"subject":"Gutters before the leaves","paragraphs":["Hi {{contact.first_name}}.","Slots are open."],"button_label":"Book now"}'; };
  try {
    await a.must('brand-boards', { action: 'save-voice', tone: 'Plain and friendly', avoid_words: 'synergy' });
    const r = await a.must('campaigns', { action: 'draft-email-copy', brief: 'Fall gutter cleaning reminder', confirm: '1' });
    assert.equal(r.subject, 'Gutters before the leaves'); assert.match(r.text, /Slots are open/);
    assert.match(seen, /Plain and friendly/); assert.match(seen, /synergy/);
    run.aiDeps.call = async () => 'not json';
    assert.equal((await a.act('campaigns', { action: 'draft-email-copy', brief: 'Fall gutter cleaning reminder', confirm: '1' })).statusCode, 502);
  } finally { run.aiDeps.configured = real; run.aiDeps.call = realCall; }
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_campaigns')).n), 0);
});

// ------------------------------------------------------------------ countdown timers
test('countdown timers: validation, the public image / json / script, from-first-view clocks, archive, isolation', async () => {
  const a = await tenant('cd-a@example.com'); const b = await tenant('cd-b@example.com');
  assert.equal((await a.act('countdown-timers', { action: 'save-timer', name: 'x', kind: 'fixed', ends_at: '' })).statusCode, 400);
  assert.equal((await a.act('countdown-timers', { action: 'save-timer', name: 'x', kind: 'duration', duration_min: '0' })).statusCode, 400);
  assert.equal((await a.act('countdown-timers', { action: 'save-timer', name: 'x', kind: 'duration', duration_min: '60', bg_color: 'red' })).statusCode, 400);
  const fixed = await a.must('countdown-timers', { action: 'save-timer', name: 'Fixed', kind: 'fixed', ends_at: '2099-06-01T12:00', tz: 'America/New_York' });
  const dur = await a.must('countdown-timers', { action: 'save-timer', name: 'Evergreen', kind: 'duration', duration_min: '120' });
  const anon = createBrowser(app);
  const gif = await anon.get(`/cd/${fixed.token}.gif`);
  assert.equal(gif.statusCode, 200); assert.match(gif.headers['content-type'], /image\/gif/); assert.match(gif.headers['cache-control'], /no-store/);
  assert.equal(gif.rawPayload.subarray(0, 6).toString(), 'GIF89a');
  const j = (await anon.get(`/cd/${fixed.token}.json`)).json();
  assert.equal(j.ended, false); assert.ok(j.remaining_ms > 1e10);
  assert.match((await anon.get(`/cd/${fixed.token}.js`)).body, /data-rh-countdown|rh_cd_/);
  assert.equal((await anon.get(`/cd/${'0'.repeat(32)}.gif`)).statusCode, 404);
  assert.notEqual((await anon.get('/cd/nonsense.gif')).statusCode, 200);
  const key = crypto.randomBytes(16).toString('hex');
  const first = (await anon.get(`/cd/${dur.token}.json?k=${key}`)).json().remaining_ms;
  assert.ok(first <= 120 * 60000 && first > 119 * 60000);
  await q('UPDATE crm_countdown_views SET first_seen_at=? WHERE viewer_key=?', [mysqlNow(-90 * 60000), key]);
  const second = (await anon.get(`/cd/${dur.token}.json?k=${key}`)).json().remaining_ms;
  assert.ok(second < 31 * 60000 && second > 29 * 60000, `a clock that started 90 minutes ago has ~30 left, got ${second}`);
  const other = crypto.randomBytes(16).toString('hex');
  assert.ok((await anon.get(`/cd/${dur.token}.json?k=${other}`)).json().remaining_ms > 119 * 60000, 'another viewer starts their own clock');
  await a.must('countdown-timers', { action: 'archive-timer', timer_id: fixed.id });
  assert.equal((await anon.get(`/cd/${fixed.token}.gif`)).statusCode, 200, 'an email already sent keeps working');
  assert.equal((await a.read('countdown-timers')).extra.timers.length, 1);
  assert.equal((await b.act('countdown-timers', { action: 'archive-timer', timer_id: dur.id })).statusCode, 404);
  assert.equal((await b.act('countdown-timers', { action: 'save-timer', timer_id: dur.id, name: 'Hijack', kind: 'duration', duration_min: '5' })).statusCode, 404);
  assert.equal((await b.read('countdown-timers')).extra.timers.length, 0);
});

// ------------------------------------------------------------------ brand boards and the design kits API
test('brand boards: validation, one default, and the design kits API reads and writes the same rows', async () => {
  const a = await tenant('brand-a@example.com'); const b = await tenant('brand-b@example.com');
  assert.equal((await a.act('brand-boards', { action: 'save-board', title: 'x', color_primary: 'red' })).statusCode, 400);
  assert.equal((await a.act('brand-boards', { action: 'save-board', title: 'x', logo_url: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await a.act('brand-boards', { action: 'save-board', title: 'x', font_body: 'Bad;Font' })).statusCode, 400);
  const one1 = await a.must('brand-boards', { action: 'save-board', title: 'One', status: 'active', color_primary: '#112233' });
  const two = await a.must('brand-boards', { action: 'save-board', title: 'Two', status: 'draft' });
  assert.equal((await a.act('brand-boards', { action: 'set-default-board', board_id: two.id })).statusCode, 409, 'a draft cannot be the email kit');
  await a.must('brand-boards', { action: 'set-default-board', board_id: one1.id });
  await a.must('brand-boards', { action: 'set-board-status', board_id: two.id, status: 'active' });
  await a.must('brand-boards', { action: 'set-default-board', board_id: two.id });
  assert.deepEqual((await q('SELECT title FROM crm_brand_boards WHERE is_default=1')).map((r) => r.title), ['Two']);
  await a.must('brand-boards', { action: 'set-board-status', board_id: two.id, status: 'archived' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_brand_boards WHERE is_default=1')).n), 0, 'archiving clears the default');
  // API
  const L = `locationId=${a.projectId}`;
  const list = (await a.b.get(`/api/v1/ghl/design-kits/?${L}`)).json();
  assert.equal(list.designKits.length, 2);
  const made = await a.b.post(`/api/v1/ghl/design-kits/?${L}`, { title: 'Via API', colors: { primary: '#445566' }, buttonRadius: 4 });
  assert.equal(made.statusCode, 200, made.body);
  const kit = made.json().designKit; assert.equal(kit.colors.primary, '#445566'); assert.equal(kit.buttonRadius, 4);
  assert.equal((await a.b.post(`/api/v1/ghl/design-kits/?${L}`, { title: 'Bad', colors: { primary: 'nope' } })).statusCode, 400);
  assert.equal((await a.b.get(`/api/v1/ghl/design-kits/${kit.id}`)).json().designKit.title, 'Via API');
  assert.equal((await b.b.get(`/api/v1/ghl/design-kits/${kit.id}`)).statusCode, 404, 'another workspace cannot read it');
  assert.equal((await b.b.get(`/api/v1/ghl/design-kits/?locationId=${b.projectId}`)).json().designKits.length, 0);
  assert.equal((await a.read('brand-boards')).extra.boards.length, 3, 'the page shows the API-made kit');
});

// ------------------------------------------------------------------ affiliates
async function formFor(t) {
  await crm.ensurePipeline(t.scope);
  const st = await one('SELECT s.id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE p.workspace_id=? AND p.project_id=? ORDER BY s.id LIMIT 1', [t.workspaceId, t.projectId]);
  return crm.createForm(t.scope, { title: 'Quote request', stage_id: st.id });
}
test('affiliates: link, lead, payment commission, approve, payout, reversal, portal, isolation', async () => {
  const a = await tenant('aff-a@example.com'); const b = await tenant('aff-b@example.com');
  await a.must('payments', { action: 'save-settings', business_name: 'CRR', tax_rate: '0' });
  assert.equal((await a.act('affiliates', { action: 'save-aff-campaign', name: 'Lead', event: 'lead', commission_kind: 'percent', percent: '10' })).statusCode, 400, 'a lead has no amount to take a percent of');
  assert.equal((await a.act('affiliates', { action: 'save-aff-campaign', name: 'Bad', commission_kind: 'percent', percent: '150' })).statusCode, 400);
  const camp = await a.must('affiliates', { action: 'save-aff-campaign', name: 'Referral', event: 'sale', commission_kind: 'percent', percent: '10', net_days: '30', landing_url: 'https://roof.example/quote' });
  const ppl = await a.must('affiliates', { action: 'add-affiliate', name: 'Ann Affiliate', email: 'ann@example.com', campaign_id: camp.id });
  assert.match(ppl.portal_token, /^[a-f0-9]{32}$/);
  assert.equal((await a.act('affiliates', { action: 'add-affiliate', name: 'Ann Again', email: 'ann@example.com' })).statusCode, 409);
  const link = await a.must('affiliates', { action: 'create-link', affiliate_id: ppl.id, campaign_id: camp.id });
  const anon = createBrowser(app);
  const click = await anon.get(`/a/${link.code}`);
  assert.equal(click.statusCode, 302);
  const loc = new URL(click.headers.location);
  assert.deepEqual([loc.origin + loc.pathname, loc.searchParams.get('utm_source'), loc.searchParams.get('utm_medium')], ['https://roof.example/quote', 'affiliate', link.code]);
  assert.equal(Number((await one('SELECT clicks FROM crm_aff_links WHERE code=?', [link.code])).clicks), 1);
  assert.equal((await anon.get('/a/aaaaaaaaaaaa')).statusCode, 404);
  // the lead's form submission carries the utm values back
  const form = await formFor(a);
  const res = await crm.capture(form.token, { name: 'Larry Lead', email: 'larry@rankhub-fixtures.com', request_key: crypto.randomUUID(), answers: {}, attribution: { utm_source: loc.searchParams.get('utm_source'), utm_medium: loc.searchParams.get('utm_medium'), utm_campaign: loc.searchParams.get('utm_campaign') } });
  assert.equal(res.received, true);
  const lead = await one("SELECT id FROM crm_contacts WHERE email='larry@rankhub-fixtures.com'");
  assert.equal(Number((await one('SELECT affiliate_id FROM crm_aff_referrals WHERE contact_id=?', [lead.id])).affiliate_id), ppl.id);
  // an expired link does not attribute
  const old = await crm.capture(form.token, { name: 'Old Click', email: 'old@rankhub-fixtures.com', request_key: crypto.randomUUID(), answers: {}, attribution: { utm_source: 'affiliate', utm_medium: link.code, utm_campaign: 'aff20200101' } });
  assert.equal(old.received, true);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_aff_referrals r JOIN crm_contacts c ON c.id=r.contact_id WHERE c.email='old@rankhub-fixtures.com'")).n), 0);
  // an affiliate cannot refer themselves
  const self = await a.act('affiliates', { action: 'record-lead', affiliate_id: ppl.id, contact_id: (await one("SELECT contact_id FROM crm_affiliates WHERE id=?", [ppl.id])).contact_id });
  assert.equal(self.statusCode, 400);
  // the customer pays: 10 percent of $200.00 = $20.00 pending, credited once
  const doc = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: lead.id, title: 'Roof repair' });
  await a.must('payments', { action: 'add-line', document_id: doc.id, description: 'Repair', quantity: '1', unit_price: '300.00', taxable: '0' });
  await a.must('payments', { action: 'finalize', document_id: doc.id });
  const key1 = crypto.randomUUID();
  const pay1 = await a.must('payments', { action: 'record-payment', document_id: doc.id, amount: '200.00', method: 'check', request_key: key1 });
  await a.act('payments', { action: 'record-payment', document_id: doc.id, amount: '200.00', method: 'check', request_key: key1 });
  let com = await q('SELECT * FROM crm_aff_commissions');
  assert.equal(com.length, 1); assert.deepEqual([Number(com[0].amount_cents), com[0].status, com[0].ref_key], [2000, 'pending', 'first']);
  // a second payment on a non-recurring campaign earns nothing more
  await a.must('payments', { action: 'record-payment', document_id: doc.id, amount: '50.00', method: 'cash', request_key: crypto.randomUUID() });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_aff_commissions')).n), 1);
  // approve, then pay out: only approved ones, net terms enforced
  await a.must('affiliates', { action: 'bulk-commissions', bulk: 'approve', commission_ids: String(com[0].id) });
  const early = await a.act('affiliates', { action: 'record-payout', affiliate_id: ppl.id, commission_ids: String(com[0].id), method: 'check', paid_on: new Date().toISOString().slice(0, 10) });
  assert.equal(early.statusCode, 409); assert.match(early.body, /not due yet/);
  const po = await a.must('affiliates', { action: 'record-payout', affiliate_id: ppl.id, commission_ids: String(com[0].id), method: 'check', reference: '1042', early: '1' });
  assert.equal(po.amount_cents, 2000);
  assert.equal((await one('SELECT status FROM crm_aff_commissions')).status, 'paid');
  assert.equal((await a.act('affiliates', { action: 'bulk-commissions', bulk: 'deny', commission_ids: String(com[0].id) })).json().result.changed, 0, 'paid never moves');
  assert.equal((await a.act('affiliates', { action: 'bulk-commissions', bulk: 'delete', confirm: '1', commission_ids: String(com[0].id) })).json().result.deleted, 0, 'paid is never deleted');
  await a.must('affiliates', { action: 'undo-payout', payout_id: po.id });
  assert.equal((await one('SELECT status FROM crm_aff_commissions')).status, 'approved');
  // the portal shows only this affiliate's own numbers
  await a.must('affiliates', { action: 'portal-link', affiliate_id: ppl.id });
  assert.equal((await anon.get(`/affiliate/${ppl.portal_token}`)).statusCode, 404, 'the old link stopped working');
  const portal = await a.must('affiliates', { action: 'portal-link', affiliate_id: ppl.id });
  const page = await anon.get(`/affiliate/${portal.portal_token}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /\$20\.00/); assert.match(page.body, /Larry L\./); assert.doesNotMatch(page.body, /larry@rankhub-fixtures\.com/);
  assert.match(page.headers['x-robots-tag'], /noindex/);
  assert.equal((await anon.get(`/affiliate/${'0'.repeat(32)}`)).statusCode, 404);
  // reversing a payment denies a commission that is still pending
  const camp2 = await a.must('affiliates', { action: 'save-aff-campaign', name: 'Recurring', event: 'sale', commission_kind: 'flat', flat_amount: '5', recurring: '1', net_days: '0' });
  await a.must('affiliates', { action: 'set-enrollment', affiliate_id: ppl.id, campaign_id: camp2.id, mode: 'add' });
  await a.must('affiliates', { action: 'set-aff-campaign-status', campaign_id: camp.id, status: 'paused' });
  await q('UPDATE crm_aff_referrals SET campaign_id=NULL WHERE affiliate_id=?', [ppl.id]); // attributed to the affiliate, not to one link's campaign
  const pay3 = await a.must('payments', { action: 'record-payment', document_id: doc.id, amount: '25.00', method: 'cash', request_key: crypto.randomUUID() });
  const pend = await one("SELECT id, ref_key, status FROM crm_aff_commissions WHERE campaign_id=?", [camp2.id]);
  assert.equal(pend.status, 'pending'); assert.match(pend.ref_key, /^pay:\d+$/);
  const pid = Number(pend.ref_key.slice(4));
  await a.must('payments', { action: 'reverse-payment', payment_id: pid, reason: 'bounced' });
  assert.equal((await one('SELECT status FROM crm_aff_commissions WHERE id=?', [pend.id])).status, 'denied');
  // isolation
  assert.equal((await b.act('affiliates', { action: 'create-link', affiliate_id: ppl.id, campaign_id: camp.id })).statusCode, 404);
  assert.equal((await b.act('affiliates', { action: 'record-payout', affiliate_id: ppl.id, commission_ids: String(com[0].id) })).statusCode, 404);
  assert.equal((await b.read('affiliates', '&tab=affiliates')).extra.affiliates.length, 0);
  assert.equal((await b.read('affiliates', '&tab=commissions')).extra.commissions.length, 0);
  void pay1; void pay3;
});
test('affiliate import is idempotent and lists rows it cannot place; non-admins cannot write', async () => {
  const a = await tenant('affimp-a@example.com');
  await a.must('affiliates', { action: 'save-aff-campaign', name: 'Referral', event: 'sale', commission_kind: 'percent', percent: '5' });
  const csv = 'email,name,campaign,code\nbob@rankhub-fixtures.com,Bob B,Referral,bobcode\nnot-an-email,X,Referral,\ncarol@rankhub-fixtures.com,Carol C,Missing,';
  const r = await a.must('affiliates', { action: 'import-affiliates', kind: 'affiliates', csv });
  assert.equal(r.created, 1); assert.equal(r.problems.length, 2);
  assert.equal((await one("SELECT code FROM crm_affiliates a JOIN crm_contacts c ON c.id=a.contact_id WHERE c.email='bob@rankhub-fixtures.com'")).code, 'bobcode');
  const again = await a.must('affiliates', { action: 'import-affiliates', kind: 'affiliates', csv: 'email,name,campaign\nbob@rankhub-fixtures.com,Bob B,Referral' });
  assert.equal(again.created, 0); assert.equal(again.skipped, 1);
  const cc = 'affiliate_email,campaign,amount,status,date,customer_email,reference\nbob@rankhub-fixtures.com,Referral,25.00,approved,2026-09-01,cust@rankhub-fixtures.com,R1';
  assert.equal((await a.must('affiliates', { action: 'import-affiliates', kind: 'commissions', csv: cc })).created, 1);
  assert.equal((await a.must('affiliates', { action: 'import-affiliates', kind: 'commissions', csv: cc })).created, 0, 'the same reference is not doubled');
  const { hashPassword } = await import('../src/auth.js');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [a.workspaceId, 'viewer-aff@example.com', hashPassword('longenough123'), 'viewer']);
  const v = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const w = await v.post(`/crm/affiliates?format=json&project=${a.projectId}`, { action: 'save-aff-campaign', name: 'Nope', commission_kind: 'percent', percent: '5' });
  assert.ok([403, 401].includes(w.statusCode), `a viewer cannot write, got ${w.statusCode}`);
});
test('affiliate workflow triggers and steps: validation, the event is raised, and the steps change the right records', async () => {
  const a = await tenant('affwf-a@example.com');
  const wfm = await import('../src/crm/workflows.js');
  const camp = await a.must('affiliates', { action: 'save-aff-campaign', name: 'Referral', event: 'sale', commission_kind: 'percent', percent: '10' });
  const wf = await a.must('workflows', { action: 'create-workflow', name: 'Welcome affiliate' });
  const w0 = await one('SELECT revision FROM crm_workflows WHERE id=?', [wf.id]);
  const def = { trigger: { type: 'affiliate_created' }, steps: [{ id: 's1', type: 'add_remove_from_affiliate_campaign', config: { campaign_id: String(camp.id), mode: 'add' } }, { id: 's2', type: 'update_affiliate', config: { payout_note: 'Zelle' } }] };
  const saved = await a.act('workflows', { action: 'save-json', workflow_id: wf.id, revision: String(w0.revision), definition: JSON.stringify(def) });
  assert.equal(saved.statusCode, 200, saved.body);
  const bad = { trigger: { type: 'affiliate_created' }, steps: [{ id: 's1', type: 'add_remove_from_affiliate_campaign', config: {} }] };
  const w1 = await one('SELECT revision FROM crm_workflows WHERE id=?', [wf.id]);
  await a.must('workflows', { action: 'save-json', workflow_id: wf.id, revision: String(w1.revision), definition: JSON.stringify(bad) });
  assert.equal((await a.act('workflows', { action: 'publish', workflow_id: wf.id })).statusCode, 400, 'the campaign is required to publish');
  const w2 = await one('SELECT revision FROM crm_workflows WHERE id=?', [wf.id]);
  await a.must('workflows', { action: 'save-json', workflow_id: wf.id, revision: String(w2.revision), definition: JSON.stringify(def) });
  await a.must('workflows', { action: 'publish', workflow_id: wf.id });
  await a.must('workflows', { action: 'set-status', workflow_id: wf.id, status: 'published' });
  const added = await a.must('affiliates', { action: 'add-affiliate', name: 'Wendy Wf', email: 'wendy@example.com' });
  assert.ok(await one("SELECT id FROM crm_workflow_events WHERE event_type='affiliate_created' AND workspace_id=?", [a.workspaceId]), 'the event was raised in the same change');
  await wfm.dispatch(a.workspaceId);
  const runRow = await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [wf.id]);
  assert.ok(runRow, 'the affiliate was enrolled');
  const { tick } = await import('../src/jobs.js');
  for (let i = 0; i < 4; i++) await tick({ budgetMs: 5000 });
  assert.equal((await one("SELECT status FROM crm_aff_enrollments WHERE affiliate_id=? AND campaign_id=?", [added.id, camp.id])).status, 'active', 'step 1 enrolled them');
  assert.equal((await one('SELECT payout_note FROM crm_affiliates WHERE id=?', [added.id])).payout_note, 'Zelle', 'step 2 updated them');
});
