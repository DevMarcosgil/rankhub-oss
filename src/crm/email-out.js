import { emailHold } from '../launch/workspace-delivery.js';
// Outbound email adapter (JobNimbus parity jn107, JN-146/147/148/151/160/169). Wires src/integrations/mail.js into
// messaging.requestSend, the review/referral requests and campaign sends.
//
// THE SWITCH: customer email goes out only when the workspace's `outbound_email` setting is ON (owner/admin, Email
// settings page; default OFF because Marcos has not approved customer email) AND SMTP_* is configured. With the switch
// off a send blocks with "Outbound email is off (Settings)" and the draft stays, exactly as before this batch.
//
// One send, three steps, never a provider call inside a transaction:
//   1. tx: lock the message, re-check consent, the switch, quiet hours (contact's zone) and the daily cap. Quiet
//      hours or a full cap => status 'queued' + a crm_email_send job for the morning. Otherwise claim it: 'sending'.
//   2. SMTP (mail.js), outside any transaction.
//   3. status 'sent' (provider response + our Message-ID) or 'failed' (the error). A message stuck in 'sending' after a
//      crash is never retried automatically (no double send); an owner can see it in the thread.
import crypto from 'node:crypto';
import dns from 'node:dns';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { enqueue, registerJob } from '../jobs.js';
import { sendMail, isConfigured } from '../integrations/mail.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { eligibility, emitDndChange } from './messaging.js';
import { DEFAULTS, emailGate, quietUntil, nextMorning, localDayStart, capCheck, domainOf, evaluateDns, validZone, minutesOf } from './comm-rules.js';
import { signalMessageEvent } from './workflow-resume.js';
import { getToggles, looksLikeBot, zoneFor } from './account-w16.js'; // W1.6 D-A1-102
import { raiseEmailEvent, emailEventIn } from './workflow-ingest.js'; // wave 2 lane 9: the Email Events trigger
import { sendHold, effectiveDailyCap, recordBounce, failedValidation } from './email-health.js'; // failedValidation: W4.3 D-A3-061 Cc / Bcc // GHL lane 12 (294-295): bounce pause, warmup ramp, bounce records
import { classifySmtpFailure } from './email-rules.js';
import { emailAttachments } from './inbox-w21.js'; // W2.1 D-A2-002: the files on an email draft go out as attachments
import { providersForSend, sendVia, mailgunOn } from './email-providers.js'; // W2.2 GHL-783/784/785: the workspace's own providers, in priority order
import { sendChain, shouldFailover } from './email-rules-w22.js';
import { firstEmailCheck, holdMessage } from './phone/w25.js'; // W2.5 D-A1-103: the first email to a contact checks the address (off until the workspace turns it on)
import { blockedDomainFor, topicBlock, senderFor, autoTag, prefToken, hasTopics } from './email-w23.js'; // W2.3: blocked domains, topics, sender priority and verification, tag openers, preference link
import { blockedMessage } from './email-rules-w23.js';
import { screenCopies, skippedNote } from './send-copies.js'; // Roofr L5: Cc and Bcc of a person's message pass the address checks
import { emailDigest } from '../harness/approval-identity.js';
import { channelSendDecision } from '../harness/policy.js'; // Harness Wave 3: this adapter is the policy gateway's first channel consumer

export const SEND_JOB = 'crm_email_send';
const toMysql = (d) => new Date(d).toISOString().slice(0, 23).replace('T', ' ');
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

// Tests swap the transport (and claim SMTP is configured) so no socket is opened.
let transport = sendMail;
let smtpConfigured = isConfigured;
export function setTransport(fn, { configured } = {}) {
  transport = fn || sendMail;
  smtpConfigured = configured === undefined ? isConfigured : () => !!configured;
}
// The same SMTP-ready answer the send path uses (honours setTransport), for other gates (reputation requests).
export const smtpReady = () => smtpConfigured();

// ---------- settings ----------
export async function emailSettings(workspaceId, db = null) {
  const sql = 'SELECT * FROM crm_workspace_settings WHERE workspace_id=?';
  const row = db ? await db.get(sql, [workspaceId]) : await one(sql, [workspaceId]);
  const s = { ...DEFAULTS, inbound_token: null, dns_result: '', ...(row || {}) };
  for (const k of ['outbound_email', 'track_opens', 'email_daily_cap']) s[k] = Number(s[k]);
  let dnsResult = null; try { dnsResult = s.dns_result ? JSON.parse(s.dns_result) : null; } catch { dnsResult = null; }
  if (dnsResult) dnsResult.advice = dnsAdvice(dnsResult); // r13-crm GHL #97: the record to add, per check
  return { ...s, dns: dnsResult };
}
export function fromAddress(s) { return s.sender_email || config.smtp.from || config.smtp.user || ''; }
export function imapConfigured() { return !!(config.imap?.host && config.imap?.user && config.imap?.pass); }
// The BCC / forward address for this workspace: <mailbox>+<token>@<mailbox domain> (with a mailbox named log@ that
// reads log+<token>@). Plus-addressing delivers it to the polled mailbox. '' until IMAP is configured.
export function inboundAddress(s) {
  const d = domainOf(config.imap?.user);
  const local = String(config.imap?.user || '').split('@')[0].split('+')[0];
  return imapConfigured() && d && local && s.inbound_token ? `${local}+${s.inbound_token}@${d}` : '';
}
export async function ensureInboundToken(workspaceId) {
  const s = await emailSettings(workspaceId);
  if (s.inbound_token) return s.inbound_token;
  const token = crypto.randomBytes(8).toString('hex');
  await q('INSERT INTO crm_workspace_settings (workspace_id, inbound_token) VALUES (?,?) ON DUPLICATE KEY UPDATE inbound_token=COALESCE(inbound_token, VALUES(inbound_token))', [workspaceId, token]);
  return (await emailSettings(workspaceId)).inbound_token;
}
// W2.2: a workspace can send when it has a provider of its own or the server mailbox is configured.
export async function canSend(workspaceId) { return smtpConfigured() || sendChain(await providersForSend(workspaceId), { mailgunOn: mailgunOn() }).length > 0; }
export async function emailStatus(workspaceId) {
  const s = await emailSettings(workspaceId);
  const can = await canSend(workspaceId);
  const paused = await emailHold(workspaceId);
  const gate = paused ? { on: false, reason: paused } : emailGate(s, can);
  return { ...gate, settings: s, smtp: can, imap: imapConfigured() };
}
// Owner/admin only (the caller checks the role). Turning the switch on is recorded in CRM activity.
export async function saveEmailSettings(scope, input) {
  const before = await emailSettings(scope.workspaceId);
  const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
  const addr = (v, label) => { const s = str(v, { max: 254, label }).toLowerCase(); if (s && !EMAIL.test(s)) fail(400, `${label} must be a valid email address`); return s; };
  const cap = Number(input.email_daily_cap ?? before.email_daily_cap);
  if (!Number.isInteger(cap) || cap < 1 || cap > 5000) fail(400, 'Daily limit must be 1-5000');
  const qs = String(input.quiet_start ?? before.quiet_start); const qe = String(input.quiet_end ?? before.quiet_end);
  if (minutesOf(qs) == null || minutesOf(qe) == null) fail(400, 'Quiet hours use HH:MM (24-hour)');
  const tz = String(input.quiet_tz ?? before.quiet_tz);
  if (!validZone(tz)) fail(400, 'Time zone must be an IANA name such as America/New_York');
  const v = {
    outbound_email: input.outbound_email === undefined ? before.outbound_email : flag(input.outbound_email),
    sender_name: str(input.sender_name ?? before.sender_name, { max: 120, label: 'From name' }).replace(/["\r\n<>]/g, ''),
    sender_email: addr(input.sender_email ?? before.sender_email, 'From address'),
    reply_to: addr(input.reply_to ?? before.reply_to, 'Reply-to'),
    email_daily_cap: cap, quiet_start: qs, quiet_end: qe, quiet_tz: tz,
    track_opens: input.track_opens === undefined ? before.track_opens : flag(input.track_opens),
  };
  const cols = Object.keys(v);
  await q(`INSERT INTO crm_workspace_settings (workspace_id, ${cols.join(', ')}, email_updated_by) VALUES (?,${cols.map(() => '?').join(',')},?)
    ON DUPLICATE KEY UPDATE ${cols.map((c) => `${c}=VALUES(${c})`).join(', ')}, email_updated_by=VALUES(email_updated_by)`, [scope.workspaceId, ...cols.map((c) => v[c]), scope.userId ?? null]);
  if (v.outbound_email !== before.outbound_email && scope.projectId) {
    await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email.switch',NULL,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, v.outbound_email ? 'Outbound email turned ON' : 'Outbound email turned OFF']);
  }
  return { saved: true, outbound_email: v.outbound_email };
}

// SPF/DMARC check on the sender domain: TXT lookups only. resolveTxt is injectable for tests.
// r13-crm GHL #97: + DKIM (TXT at <selector>._domainkey.<domain> for the common provider selectors) and, per check, the
// record to add (dnsAdvice). Public DNS only, $0, nothing is sent. setResolveTxt() lets tests fake the page's lookups.
export const DKIM_SELECTORS = ['google', 'selector1', 'selector2', 'default', 'k1', 'k2', 's1', 's2', 'mail', 'dkim', 'smtp', 'resend', 'zoho', 'hostingermail1', 'mxvault'];
let resolveTxtImpl = null;
export function setResolveTxt(fn) { resolveTxtImpl = fn || null; }
const SPF_INCLUDES = [[/google|gmail/i, '_spf.google.com'], [/outlook|office365|microsoft/i, 'spf.protection.outlook.com'], [/zoho/i, 'zoho.com'], [/sendgrid/i, 'sendgrid.net'], [/mailgun/i, 'mailgun.org'], [/hostinger/i, '_spf.mail.hostinger.com'], [/amazonaws|amazonses/i, 'amazonses.com'], [/resend/i, 'amazonses.com']];
export function dnsAdvice(r, { smtpHost = config.smtp?.host || '' } = {}) {
  if (!r || !r.domain) return {};
  const inc = (SPF_INCLUDES.find(([re]) => re.test(smtpHost)) || [])[1];
  return {
    spf: r.spf === 'pass' ? '' : `TXT  ${r.domain}  "v=spf1 ${inc ? `include:${inc}` : 'include:<your email provider>'} ~all"`,
    dmarc: r.dmarc === 'pass' ? '' : `TXT  _dmarc.${r.domain}  "v=DMARC1; p=none; rua=mailto:dmarc@${r.domain}"`,
    dkim: r.dkim === 'pass' || r.dkim === undefined ? '' : `Turn on DKIM signing in your email provider's settings; it gives you a TXT (or CNAME) record named <selector>._domainkey.${r.domain} to add here. Checked selectors: ${(r.dkim_checked || DKIM_SELECTORS).join(', ')}.`,
  };
}
export async function checkSenderDns(workspaceId, { resolveTxt = resolveTxtImpl || dns.promises.resolveTxt } = {}) {
  const s = await emailSettings(workspaceId);
  const domain = domainOf(fromAddress(s));
  if (!domain) fail(400, 'Set a From address (or SMTP_FROM) first');
  const look = async (name) => {
    try { return await Promise.race([resolveTxt(name), new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), 5000).unref())]); }
    catch (e) { if (['ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'ETIMEOUT', 'ENOTIMP', 'EREFUSED'].includes(e.code)) return []; throw e; }
  };
  const result = { ...evaluateDns(domain, { root: await look(domain), dmarc: await look(`_dmarc.${domain}`) }), checked_at: new Date().toISOString() };
  // r13-crm: DKIM, the first common selector that publishes a v=DKIM1 (or p=) key.
  const dk = await Promise.all(DKIM_SELECTORS.map(async (sel) => [sel, (await look(`${sel}._domainkey.${domain}`)).map((r) => (Array.isArray(r) ? r.join('') : String(r))).find((t) => /(^|;)\s*(v=DKIM1|p=)/i.test(t)) || '']));
  const hit = dk.find(([, rec]) => rec);
  Object.assign(result, { dkim: hit ? 'pass' : 'missing', dkim_selector: hit ? hit[0] : '', dkim_record: hit ? hit[1].slice(0, 90) : '' });
  // The column is VARCHAR(1000): keep the stored JSON whole (trim the long records first, never cut the JSON).
  const stored = { ...result, spf_record: result.spf_record.slice(0, 240), dmarc_record: result.dmarc_record.slice(0, 240) };
  let json = JSON.stringify(stored);
  if (json.length > 1000) json = JSON.stringify({ ...stored, dkim_record: '', spf_record: stored.spf_record.slice(0, 120), dmarc_record: stored.dmarc_record.slice(0, 120) });
  await q('INSERT INTO crm_workspace_settings (workspace_id, dns_result) VALUES (?,?) ON DUPLICATE KEY UPDATE dns_result=VALUES(dns_result)', [workspaceId, json.slice(0, 1000)]);
  return { ...result, dkim_checked: DKIM_SELECTORS, advice: dnsAdvice(result) };
}

// ---------- unsubscribe + open tokens ----------
const sign = (id) => crypto.createHmac('sha256', config.sessionSecret || 'dev-secret-not-for-production').update(`unsub:${id}`).digest('base64url').slice(0, 22);
export function unsubscribeToken(messageId) { return `${messageId}.${sign(messageId)}`; }
export function verifyUnsubscribe(token) {
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{22})$/.exec(String(token || ''));
  if (!m) return null;
  const a = Buffer.from(m[2]); const b = Buffer.from(sign(m[1]));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? Number(m[1]) : null;
}
export async function unsubscribe(token, { reason = '' } = {}) {
  const id = verifyUnsubscribe(token);
  if (!id) return null;
  const m = await one("SELECT m.workspace_id, m.project_id, m.destination, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.channel='email'", [id]);
  if (!m) return null;
  return tx(async (db) => {
    const was = await db.get("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=? FOR UPDATE", [m.contact_id, m.workspace_id]);
    await db.run(`INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,?,'revoked',1,'Unsubscribe link')
      ON DUPLICATE KEY UPDATE suppressed=1, status='revoked', source='Unsubscribe link', updated_at=CURRENT_TIMESTAMP(3)`, [m.contact_id, m.workspace_id, m.project_id, m.destination]);
    await db.run("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,'consent.unsubscribed',?,?)", [m.workspace_id, m.project_id, m.contact_id, `Unsubscribed by email link${reason ? ` (${reason})` : ''}`]);
    await emitDndChange(db, { workspaceId: m.workspace_id, projectId: m.project_id, userId: null }, m.contact_id, 'email', was?.suppressed, 1, 'unsubscribe');
    await emailEventIn(db, { workspaceId: m.workspace_id, projectId: m.project_id, userId: null }, m.contact_id, 'unsubscribed', { message_id: id });
    return { unsubscribed: true, workspace_id: m.workspace_id };
  });
}

// W2.2 D-A2-042: the contact's own way back. Its own signed link (a different signature from the unsubscribe one), per message and so per contact.
const signResub = (id) => crypto.createHmac('sha256', config.sessionSecret || 'dev-secret-not-for-production').update(`resub:${id}`).digest('base64url').slice(0, 22);
export const resubscribeToken = (messageId) => `${messageId}.${signResub(messageId)}`;
export function verifyResubscribe(token) {
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{22})$/.exec(String(token || ''));
  if (!m) return null;
  const a = Buffer.from(m[2]); const b = Buffer.from(signResub(m[1]));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? Number(m[1]) : null;
}
export async function recordOpen(token, { userAgent } = {}) {
  if (!/^[a-f0-9]{32}$/.test(String(token))) return false;
  if (userAgent !== undefined) { // W1.6 D-A1-102: with bot detection on, a scanner's open is not counted and starts nothing
    const seen = await one('SELECT workspace_id, sent_at FROM crm_messages WHERE open_token=? AND workspace_id>0', [token]);
    if (seen && (await getToggles(seen.workspace_id)).bot_detection && looksLikeBot({ userAgent, sentAt: seen.sent_at })) return false;
  }
  const r = await q("UPDATE crm_messages SET opened_at=COALESCE(opened_at, CURRENT_TIMESTAMP(3)), open_count=open_count+1 WHERE open_token=? AND status='sent'", [token]);
  if (r.affectedRows > 0) { // 247: a run waiting for "the contact opens an email" resumes
    const m = await one('SELECT id, workspace_id FROM crm_messages WHERE open_token=? AND workspace_id>0', [token]);
    if (m) { await signalMessageEvent('email_opened', m.id); await raiseEmailEvent('opened', m.id); await autoTag(m.id, 'open').catch((e) => console.error('auto tag failed:', e.message)); }
  }
  return r.affectedRows > 0;
}
const splitList = (v) => String(v || '').split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean); // W2.1: the stored CC / BCC list
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// W2.2 GHL-785: one message down the provider chain. A failure that is not a refused address moves on to the next provider.
async function runChain(chain, msg, workspaceId, source = null) {
  let r = { sent: false, reason: 'No sending provider is set up' }; let bounce = { bounce: false };
  for (const step of chain) {
    const paused = await emailHold(workspaceId, source);
    if (paused) return { r: { sent: false, reason: paused }, bounce: { bounce: false } };
    try { r = await sendVia(step, msg, transport); }
    catch (e) { r = { sent: false, reason: e.message }; }
    if (step.provider?.label && r) r = { ...r, response: `[${step.provider.label}] ${r.response || ''}`.trim() };
    if (r?.sent) { bounce = { bounce: false }; break; }
    bounce = classifySmtpFailure(r?.reason); // GHL lane 12 (294): a refused recipient is a bounce
    if (!shouldFailover(r?.reason, { bounce: bounce.bounce })) break;
  }
  return { r, bounce };
}
// A message that is not a CRM message (a test send to the signed-in person). Goes through the same chain and failover; no row is written.
// `only`: try just this provider (the Test button on the providers page).
export async function sendDirect(workspaceId, msg, { only = null } = {}) {
  const paused = await emailHold(workspaceId);
  if (paused) return { sent: false, reason: paused };
  const chain = only ? [{ type: 'provider', provider: only }] : sendChain(await providersForSend(workspaceId), { serverSmtp: smtpConfigured(), mailgunOn: mailgunOn() });
  if (!chain.length) return { sent: false, reason: 'No sending provider is set up. Add one under Email delivery, or ask the server owner to set SMTP_*.' };
  const from = msg.from || msg.senderEmail || chain[0]?.provider?.from_email || fromAddress(await emailSettings(workspaceId));
  return (await runChain(chain, { ...msg, from }, workspaceId)).r;
}

// ---------- delivery ----------
// opts: projectId (a request must own the message), actorId, fromJob (the worker re-queues instead of enqueueing),
// policyApproved (an owner-approved harness_approvals execution: the policy channel gate was the approval itself).
export async function deliver(workspaceId, messageId, { projectId = null, actorId = null, fromJob = false, now = new Date(), policyApproved = false, approvedEmailDigest = null, approvalControl = null } = {}) {
  { const hold = await firstEmailCheck(workspaceId, messageId, projectId); if (hold) return holdMessage({ workspaceId, projectId, userId: actorId }, messageId, hold); }
  // W2.2: the workspace's own providers (custom SMTP, Mailgun) come first, in their saved order; the server mailbox (SMTP_*) is the last resort.
  const chain = sendChain(await providersForSend(workspaceId), { serverSmtp: smtpConfigured(), mailgunOn: mailgunOn() });
  const smtpOn = chain.length > 0;
  const control = config.harness?.runtime && policyApproved ? async () => {
    if (!approvalControl) throw new Error('Missing email approval context.');
    const { assertHarnessActive } = await import('../harness/controls.js');
    await assertHarnessActive({ ...approvalControl, workspaceId, projectId, tool: 'crm/email-out' });
  } : null;
  if (control) await control();
  let reviewedFiles = null;
  const plan = await tx(async (db) => {
    const m = await db.get(`SELECT m.*, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
      WHERE m.id=? AND m.workspace_id=?${projectId ? ' AND m.project_id=?' : ''} AND m.direction='outbound' AND m.channel='email' FOR UPDATE`, projectId ? [messageId, workspaceId, projectId] : [messageId, workspaceId]);
    if (!m || !['draft', 'blocked', 'queued'].includes(m.status)) return { skip: true, id: messageId, status: m?.status || 'missing', sent: false };
    const scope = { workspaceId, projectId: m.project_id, userId: actorId };
    const s = await emailSettings(workspaceId, db);
    const block = async (why) => {
      await db.run("UPDATE crm_messages SET status='blocked', blocked_reason=?, queued_until=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [why.slice(0, 200), m.id]);
      await activity(db, scope, 'message.blocked', m.id, why);
      return { id: m.id, status: 'blocked', reason: why, sent: false };
    };
    const queue = async (until, why) => {
      await db.run("UPDATE crm_messages SET status='queued', blocked_reason=?, queued_until=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [why.slice(0, 200), toMysql(until).slice(0, 19), m.id]);
      if (!fromJob) db.after(async () => {
        const jid = await enqueue(SEND_JOB, { key: `email:${m.id}`, messageId: m.id }, { workspaceId, runAfter: toMysql(until).slice(0, 19), dedupe: true });
        await q('UPDATE jobs SET run_after=? WHERE id=? AND state="queued"', [toMysql(until).slice(0, 19), jid]);
      });
      await activity(db, scope, 'message.queued', m.id, why);
      return { id: m.id, status: 'queued', reason: why, until, sent: false };
    };
    const why = await eligibility(db, scope, m.contact_id, 'email', m.destination);
    if (why) return block(why);
    const blockedDomain = await blockedDomainFor(db, workspaceId, m.destination); // W2.3 D-A1-118: the workspace never mails this domain
    if (blockedDomain) return block(blockedMessage(blockedDomain));
    // W4.3 D-A3-061: only a workflow message, and only with CRM_WORKFLOW_EMAIL_OPTIONS on. Cc and Bcc (at most 5 each) pass the checks
    // that do not need a contact: a valid address, not suppressed or revoked in this workspace, blocked domains and the failed-address
    // check. Consent belongs to a contact, so the contact's consent is not asked of these addresses. Other sends are unchanged.
    // A workflow message with Cc or Bcc fails closed while CRM_WORKFLOW_EMAIL_OPTIONS is off: it is blocked, never sent unchecked.
    // Other messages (inbox-composed Cc and Bcc) are not changed by this PR.
    if (m.source_type === 'workflow' && !config.crm?.workflowEmailOptions && (splitList(m.cc).length || splitList(m.bcc).length)) {
      return block('Cc and Bcc are off (CRM_WORKFLOW_EMAIL_OPTIONS); this workflow email was not sent');
    }
    if (m.source_type === 'workflow' && config.crm?.workflowEmailOptions) {
      const copies = { cc: splitList(m.cc), bcc: splitList(m.bcc) };
      if (copies.cc.length > 5 || copies.bcc.length > 5) return block('Cc and Bcc take at most 5 addresses each');
      for (const a of [...copies.cc, ...copies.bcc]) {
        if (!EMAIL.test(a)) return block(`Cc or Bcc: ${a.slice(0, 80)} is not an email address`);
        const sup = await db.get("SELECT 1 AS x FROM crm_consent WHERE workspace_id=? AND channel='email' AND LOWER(address)=? AND (suppressed=1 OR status='revoked') LIMIT 1", [workspaceId, a]);
        if (sup) return block(`Cc or Bcc ${a.slice(0, 80)}: opted out or unsubscribed in this workspace`);
        const bd = await blockedDomainFor(db, workspaceId, a);
        if (bd) return block(blockedMessage(bd));
        const bad = await failedValidation(db, workspaceId, a);
        if (bad) return block(`Cc or Bcc ${a.slice(0, 80)}: ${bad}`);
      }
    }
    // Roofr L5 RX-w5-25: a message written by a person (the inbox composer, a send dialog) with Cc or Bcc passes the same address checks:
    // an address that opted out, is on a blocked domain or failed the email check is dropped from the copies (the main recipient still
    // gets the message) and the drop is written to the message's activity. Workflow messages are handled above.
    if (m.source_type !== 'workflow' && (splitList(m.cc).length || splitList(m.bcc).length)) {
      const kept = await screenCopies(db, workspaceId, { cc: splitList(m.cc), bcc: splitList(m.bcc), to: m.destination });
      m.cc = kept.cc.join(', '); m.bcc = kept.bcc.join(', ');
      if (kept.skipped.length) await activity(db, scope, 'message.copies_dropped', m.id, skippedNote(kept.skipped));
    }
    const topicWhy = await topicBlock(db, workspaceId, m.campaign_id, m.contact_id); // W2.3 D-A2-043: the contact left this topic
    if (topicWhy) return block(topicWhy);
    const paused = await emailHold(workspaceId, m.source_type, db);
    if (paused) return block(paused);
    const gate = emailGate(s, smtpOn);
    if (!gate.on) return block(gate.reason);
    // Harness Wave 3 (HARNESS_POLICY): the policy gateway's channel gates, read from the
    // workspace policy record — a cross-channel quiet-hours window / daily send cap queues
    // the send; sends=draft_only or owner_queue holds it in the owner approval queue
    // (harness_approvals) instead of sending. At the default policy (sends=confirm, no
    // policy window or cap) this allows and the chain below is exactly the pre-Wave-3 one:
    // the existing switch/consent/quiet-hours/cap gates ARE the default policy.
    if (config.harness?.policy) {
      reviewedFiles = await emailAttachments(workspaceId, m.id);
      m.attachment_manifest = reviewedFiles.map(file => ({
        name: file.filename, mime: file.contentType, hash: crypto.createHash('sha256').update(file.content).digest('hex'),
      }));
    }
    // Check under the same row lock that claims this exact message for delivery.
    if (policyApproved && emailDigest(m) !== approvedEmailDigest) return block('Email changed since review. Queue a new approval.');
    const pol = await channelSendDecision(workspaceId, { channel: 'email', messageId: m.id, projectId: m.project_id, actorId, message: m, policyApproved });
    if (!pol.allow && pol.action === 'queue') return queue(pol.until, pol.reason);
    if (!pol.allow) return block(pol.reason);
    const hold = await sendHold(db, workspaceId, now); // GHL lane 12: the bounce rate paused sending
    if (hold) return block(hold);
    if (m.campaign_id) { // GHL lane 12 (294): a cancelled campaign sends nothing more; a paused one waits
      const run = await db.get('SELECT run_status FROM crm_campaigns WHERE id=? AND workspace_id=?', [m.campaign_id, workspaceId]);
      if (run?.run_status === 'cancelled') {
        await db.run("UPDATE crm_messages SET status='discarded', blocked_reason='Campaign cancelled', queued_until=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [m.id, workspaceId]);
        return { id: m.id, status: 'discarded', reason: 'Campaign cancelled', sent: false };
      }
      if (run?.run_status === 'paused') return queue(new Date(now.getTime() + 10 * 60000), 'Campaign paused; waits until it is resumed');
    }
    const contact = await db.get('SELECT timezone FROM crm_contacts WHERE id=? AND workspace_id=?', [m.contact_id, workspaceId]);
    const tz = zoneFor(contact?.timezone, await getToggles(workspaceId, db), s.quiet_tz, validZone); // W1.6 D-A1-102
    const quiet = quietUntil(now, { quiet_start: s.quiet_start, quiet_end: s.quiet_end, tz });
    if (quiet) return queue(quiet, `Quiet hours (${s.quiet_start}-${s.quiet_end} ${tz}); queued until they end`);
    const n = Number((await db.get("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND channel='email' AND status IN ('sending','sent') AND sent_at>=?", [workspaceId, toMysql(localDayStart(now, s.quiet_tz))])).n);
    // W2.3 D-A1-122: campaign, then the sending person, then the workspace, then the first provider, then the server mailbox; the per-type sending domain
    // (D-A2-110) replaces the domain part; with sender verification on, only a confirmed address is used (D-A1-119).
    const snd = await senderFor(db, workspaceId, m, s, { providerFrom: chain[0]?.provider?.from_email || '', serverFrom: config.smtp.from || config.smtp.user || '' });
    if (snd.blocked) return block(snd.blocked);
    const from = snd.email || fromAddress(s);
    const ramp = await effectiveDailyCap(db, workspaceId, from, s.email_daily_cap, { now, tz: s.quiet_tz }); // GHL lane 12 (295): a new domain's warmup ramp only ever lowers the limit
    const cap = capCheck(n, ramp.cap);
    if (!cap.allowed) return queue(nextMorning(now, s), ramp.warmup ? `Warmup limit (${cap.limit} today, day ${ramp.warmup.day + 1}) reached; queued for tomorrow morning` : `Daily email limit (${cap.limit}) reached; queued for tomorrow morning`);
    const pmid = `rh.${m.id}.${crypto.randomBytes(6).toString('hex')}@${domainOf(from) || 'rankhub.invalid'}`;
    const openToken = s.track_opens ? crypto.randomBytes(16).toString('hex') : null;
    await db.run("UPDATE crm_messages SET status='sending', blocked_reason='', queued_until=NULL, provider_message_id=?, open_token=?, sent_at=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [pmid, openToken, toMysql(now), m.id]);
    let replyTo = s.reply_to;
    if (!replyTo && imapConfigured() && s.inbound_token) replyTo = inboundAddress(s);
    return { send: { id: m.id, source: m.source_type, scope, to: m.destination, cc: splitList(m.cc), bcc: splitList(m.bcc), subject: m.subject, body: m.body, bodyHtml: m.body_html || '', campaign: m.campaign_id, marketing: !!(m.campaign_id || m.sequence_id || m.source_type === 'workflow'), /* W4.2: an automated workflow email carries the unsubscribe line and header like a campaign */ unsubMode: s.unsub_mode || 'two_step', senderEmail: snd.explicit ? snd.email : '', from, fromName: snd.name || s.sender_name, replyTo, pmid, openToken } };
  });
  if (!plan.send) return plan;
  const p = plan.send;
  let text = p.body; const headers = {}; let unsubUrl = ''; let prefUrl = '';
  if (p.marketing) { // W2.2: a sequence email carries the unsubscribe line like a campaign
    const url = `${config.appUrl}/u/${unsubscribeToken(p.id)}`;
    unsubUrl = url;
    text += `\n\n--\nUnsubscribe: ${url}`;
    if (await hasTopics(workspaceId, p.scope.projectId)) { prefUrl = `${config.appUrl}/prefs/${prefToken(p.id)}`; text += `\nChoose which emails you get: ${prefUrl}`; } // W2.3 D-A2-043
    headers['List-Unsubscribe'] = `<${url}>`;
    if (p.unsubMode === 'one_step') headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click'; // W2.2 GHL-794: mail apps unsubscribe in one tap (RFC 8058)
  }
  const pixel = p.openToken ? `<img src="${config.appUrl}/o/${p.openToken}.gif" width="1" height="1" alt="">` : '';
  let html = p.openToken ? `<div>${esc(text).replace(/\r?\n/g, '<br>')}</div>${pixel}` : '';
  // r13-crm BQ-19: a block-built campaign email carries its own rendered HTML (links through /k/); the unsubscribe line
  // and the open pixel go in before </body>. Render only: the send switch and every gate above are unchanged.
  if (p.bodyHtml) {
    const extra = `${unsubUrl ? `<p style="font-family:Arial,Helvetica,sans-serif;font-size:12px;text-align:center">Unsubscribe: <a href="${esc(unsubUrl)}">${esc(unsubUrl)}</a>${prefUrl ? ` | <a href="${esc(prefUrl)}">Choose which emails you get</a>` : ''}</p>` : ''}${pixel}`;
    html = p.bodyHtml.includes('</body>') ? p.bodyHtml.replace('</body>', `${extra}</body>`) : p.bodyHtml + extra;
  }
  let r;
  let attachments = [];
  try { attachments = reviewedFiles ?? await emailAttachments(workspaceId, p.id); } catch (e) { console.error('attachment read failed:', e.message); }
  const msg = { to: p.to, cc: p.cc, bcc: p.bcc, attachments, subject: p.subject, text, html, from: p.from, senderEmail: p.senderEmail, fromName: p.fromName, replyTo: p.replyTo, messageId: p.pmid, headers };
  if (control) {
    try { await control(); }
    catch (err) {
      await q("UPDATE crm_messages SET status='blocked', sent_at=NULL, open_token=NULL, blocked_reason='Harness suspended this send before transport.' WHERE workspace_id=? AND project_id=? AND id=? AND status='sending'",
        [workspaceId, projectId, p.id]);
      throw err;
    }
  }
  const ran = await runChain(chain, msg, workspaceId, p.source);
  r = ran.r; const bounce = ran.bounce;
  const sent = !!r?.sent;
  await q(`UPDATE crm_messages SET status=?, provider_response=?, delivery_error=?, updated_at=CURRENT_TIMESTAMP(3)${sent ? '' : ', open_token=NULL'} WHERE id=? AND status='sending'`,
    [sent ? 'sent' : 'failed', String(r?.response || '').slice(0, 255), sent ? '' : String(r?.reason || 'Unknown error').slice(0, 255), p.id]);
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)', [p.scope.workspaceId, p.scope.projectId, p.scope.userId ?? null, sent ? 'message.sent' : 'message.failed', p.id, sent ? `Email sent to ${p.to}` : `Email failed: ${String(r?.reason || '').slice(0, 200)}`]);
  if (sent) await raiseEmailEvent('delivered', p.id); // wave 2 lane 9: accepted by the mail server (a bounce arrives later through an inbound hook)
  if (bounce.bounce) await recordBounce({ workspaceId, address: p.to, messageId: p.id, kind: bounce.kind, statusCode: bounce.code, reason: String(r?.reason || ''), source: 'smtp' }).catch((e) => console.error('bounce record failed:', e.message));
  return sent ? { id: p.id, status: 'sent', sent: true, provider_message_id: p.pmid } : { id: p.id, status: 'failed', sent: false, reason: r?.reason || 'Unknown error' };
}

registerJob(SEND_JOB, async (job) => {
  const out = await deliver(job.workspace_id, Number(job.payload.messageId), { fromJob: true });
  if (out.status === 'queued') return { done: false, next: toMysql(out.until).slice(0, 19) };
  return { done: true, result: { status: out.status, reason: out.reason || '' } };
});

// Campaign send (JN-169/294): a snapshotted campaign's drafts go out one job each, so consent, quiet hours and the
// daily cap are re-checked per message at send time. Refused while the switch is off.
export async function sendCampaign(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Confirm the send');
  const k = await one('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.campaign_id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Campaign not found');
  if (k.channel !== 'email') fail(409, 'Only email campaigns can be sent; SMS has no provider');
  if (k.status !== 'snapshotted') fail(409, 'Freeze the audience (snapshot) before sending');
  const paused = await emailHold(scope.workspaceId);
  if (paused) fail(409, paused);
  const gate = emailGate(await emailSettings(scope.workspaceId), await canSend(scope.workspaceId));
  if (!gate.on) fail(409, gate.reason);
  const rows = await q("SELECT id FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND channel='email' AND direction='outbound' AND status IN ('draft','blocked')", [k.id, scope.workspaceId]);
  for (const r of rows) await enqueue(SEND_JOB, { key: `email:${r.id}`, messageId: r.id }, { workspaceId: scope.workspaceId, dedupe: true });
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'campaign.send_queued',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, k.id, `${rows.length} email(s) queued`]);
  return { id: k.id, queued: rows.length };
}
