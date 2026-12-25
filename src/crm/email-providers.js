// A workspace's own email sending providers, W2.2 (GHL-783 custom SMTP, GHL-784 own Mailgun, GHL-785 priority order and failover).
// Owner and admin only. What ships:
//   - custom SMTP: host, port (25, 465, 587 or 2525 only), login and password. The password is sealed with the connector key and is
//     never shown again, logged or returned. The host is resolved and checked by the network guard at save time AND on every
//     connection (guardedLookup), so a name that later points at a private address is refused.
//   - Mailgun: the API key is sealed the same way. Only api.mailgun.net / api.eu.mailgun.net are ever called. Behind CRM_MAILGUN=1
//     (default off) because it needs the owner's own Mailgun account.
//   - priority: providers are tried in order; a send that fails for a reason other than a refused address moves to the next one, and
//     the server's own mailbox (SMTP_*) is the last resort when it is configured.
// The switch for customer email (outbound_email) and every send gate stay in email-out.js: this file only knows how to hand one
// message to one provider.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { tx, fail, activity, idOf } from './store.js';
import { hostChecker, guardedLookup } from '../engines/broken-links-guard.js';
import { cleanProvider, MAX_PROVIDERS, MAILGUN_HOSTS, safeReason, reorderPlan } from './email-rules-w22.js';
import { sendOAuthMessage } from './email-oauth.js';

const binding = (workspaceId, id) => `crm_email_provider:${workspaceId}:${id}`;
export const mailgunOn = () => !!config.crm?.mailgunEnabled;
const PUBLIC = 'id, kind, label, host, port, username, domain, region, from_email, priority, enabled, status, last_error, last_tested_at, created_at';

// What the settings page shows. The secret column is never selected here.
export async function listProviders(scope) {
  const rows = await q(`SELECT ${PUBLIC} FROM crm_email_providers WHERE workspace_id=? ORDER BY priority, id LIMIT 20`, [scope.workspaceId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), port: Number(r.port), priority: Number(r.priority), enabled: !!Number(r.enabled), has_secret: true, usable: r.kind !== 'mailgun' || mailgunOn() }));
}
// The rows a send walks through, with the secret still sealed (opened only by sendVia).
export async function providersForSend(workspaceId, db = null) {
  const sql = 'SELECT * FROM crm_email_providers WHERE workspace_id=? AND enabled=1 ORDER BY priority, id LIMIT 20';
  return db ? db.all(sql, [workspaceId]) : q(sql, [workspaceId]);
}

export async function saveProvider(scope, input) {
  const editing = !!input.provider_id;
  const c = cleanProvider(input, { mailgunOn: mailgunOn(), editing });
  if (c.error) fail(400, c.error);
  const v = c.value;
  if (v.kind === 'smtp') {
    const refused = await hostChecker()(`https://${v.host}/`);
    if (refused) fail(400, 'That mail server address is not allowed');
  }
  return tx(async (db) => {
    let row = null;
    if (editing) {
      row = await db.get('SELECT * FROM crm_email_providers WHERE id=? AND workspace_id=? FOR UPDATE', [idOf(input.provider_id, 'Provider'), scope.workspaceId]);
      if (!row) fail(404, 'Provider not found');
      if (row.kind !== v.kind) fail(400, 'A provider cannot change its type. Add a new one.');
    } else {
      const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_email_providers WHERE workspace_id=?', [scope.workspaceId])).n);
      if (n >= MAX_PROVIDERS) fail(400, `Use up to ${MAX_PROVIDERS} sending providers`);
    }
    let id = row?.id;
    if (!row) {
      const top = Number((await db.get('SELECT COALESCE(MAX(priority),0) AS p FROM crm_email_providers WHERE workspace_id=?', [scope.workspaceId])).p);
      const r = await db.run('INSERT INTO crm_email_providers (workspace_id, kind, label, host, port, username, domain, region, from_email, priority, enabled, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, v.kind, v.label, v.host, v.port || 587, v.username, v.domain, v.region, v.from_email, top + 1, v.enabled, scope.userId ?? null]);
      id = r.insertId;
    } else {
      await db.run("UPDATE crm_email_providers SET label=?, host=?, port=?, username=?, domain=?, region=?, from_email=?, enabled=?, status='untested', last_error='' WHERE id=? AND workspace_id=?",
        [v.label, v.host, v.port || 587, v.username, v.domain, v.region, v.from_email, v.enabled, id, scope.workspaceId]);
    }
    if (v.secret) await db.run('UPDATE crm_email_providers SET secret=? WHERE id=? AND workspace_id=?', [JSON.stringify(seal(v.secret, binding(scope.workspaceId, id))), id, scope.workspaceId]);
    await activity(db, scope, editing ? 'email_provider.updated' : 'email_provider.created', id, `${v.kind}: ${v.label}`);
    return { id: Number(id) };
  });
}
export async function deleteProvider(scope, input) {
  if (!['1', 'true', 'on', true].includes(input.confirm)) fail(400, 'Confirm the delete');
  return tx(async (db) => {
    const p = await db.get('SELECT id, label FROM crm_email_providers WHERE id=? AND workspace_id=? FOR UPDATE', [idOf(input.provider_id, 'Provider'), scope.workspaceId]);
    if (!p) fail(404, 'Provider not found');
    await db.run('DELETE FROM crm_email_providers WHERE id=? AND workspace_id=?', [p.id, scope.workspaceId]);
    await activity(db, scope, 'email_provider.deleted', p.id, p.label);
    return { deleted: true, id: Number(p.id) };
  });
}
// ids: every provider id once, first = tried first (GHL-785).
export async function reorderProviders(scope, input) {
  const have = await q('SELECT id FROM crm_email_providers WHERE workspace_id=?', [scope.workspaceId]);
  const plan = reorderPlan(input.order ?? input.ids, have.map((r) => r.id));
  if (plan.error) fail(400, plan.error);
  return tx(async (db) => {
    let i = 1;
    for (const id of plan.value) await db.run('UPDATE crm_email_providers SET priority=? WHERE id=? AND workspace_id=?', [i++, id, scope.workspaceId]);
    await activity(db, scope, 'email_provider.reordered', null, plan.value.join(','));
    return { order: plan.value };
  });
}
export async function recordTest(workspaceId, id, ok, reason) {
  await q('UPDATE crm_email_providers SET status=?, last_error=?, last_tested_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?', [ok ? 'ok' : 'error', ok ? '' : String(reason || 'Failed').slice(0, 255), id, workspaceId]);
}
export async function providerRow(workspaceId, id) {
  const p = await one('SELECT * FROM crm_email_providers WHERE id=? AND workspace_id=?', [idOf(id, 'Provider'), workspaceId]);
  if (!p) fail(404, 'Provider not found');
  return p;
}

// ---------- sending ----------
let mailgunFetch = null;
export function setMailgunFetch(fn) { mailgunFetch = fn || null; }
const openSecret = (p) => unseal(JSON.parse(p.secret), binding(p.workspace_id, p.id));

// Mailgun HTTP API. The host is one of two fixed names; the domain is a validated host name placed in the path.
export async function sendMailgun(msg, p, key) {
  const host = MAILGUN_HOSTS[p.region];
  if (!host || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(p.domain)) return { sent: false, reason: 'The Mailgun settings are not valid' };
  const fd = new FormData();
  const from = msg.fromName ? `${String(msg.fromName).replace(/["\\\r\n<>]/g, '')} <${msg.from}>` : msg.from;
  fd.append('from', from);
  for (const t of [].concat(msg.to || [])) fd.append('to', t);
  for (const t of [].concat(msg.cc || [])) fd.append('cc', t);
  for (const t of [].concat(msg.bcc || [])) fd.append('bcc', t);
  fd.append('subject', String(msg.subject || '').replace(/[\r\n]+/g, ' '));
  fd.append('text', msg.text || '');
  if (msg.html) fd.append('html', msg.html);
  if (msg.replyTo) fd.append('h:Reply-To', msg.replyTo);
  if (msg.messageId) fd.append('h:Message-Id', `<${msg.messageId}>`);
  for (const [k, v] of Object.entries(msg.headers || {})) if (/^[A-Za-z][A-Za-z0-9-]{0,60}$/.test(k)) fd.append(`h:${k}`, String(v).replace(/[\r\n]+/g, ' '));
  for (const a of msg.attachments || []) if (a?.filename) fd.append('attachment', new Blob([a.content], { type: a.contentType || 'application/octet-stream' }), String(a.filename).replace(/["\r\n]/g, '_'));
  try {
    const res = await (mailgunFetch || fetch)(`https://${host}/v3/${p.domain}/messages`, {
      method: 'POST', body: fd, redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Basic ${Buffer.from(`api:${key}`).toString('base64')}` },
    });
    const text = (await res.text().catch(() => '')).slice(0, 400);
    if (res.ok) return { sent: true, response: 'Mailgun accepted the message' };
    return { sent: false, reason: `Mailgun ${res.status}: ${safeReason(text, [key])}` };
  } catch (e) { return { sent: false, reason: `Mailgun could not be reached: ${safeReason(e.message, [key])}` }; }
}

// One message to one entry of the chain. `send` is the SMTP function (email-out passes its swappable transport).
export async function sendVia(entry, msg, send) {
  if (entry.type === 'server') return send(msg);
  const p = entry.provider;
  let secret;
  try { secret = openSecret(p); } catch { return { sent: false, reason: 'The saved password could not be read. Save the provider again.' }; }
  const m = { ...msg, from: msg.senderEmail || p.from_email || msg.from };
  if (p.kind === 'google' || p.kind === 'microsoft') return sendOAuthMessage(m, p); // Connect Email wizard connections send through the provider API
  if (p.kind === 'mailgun') return sendMailgun(m, p, secret.api_key);
  const r = await send(m, { smtp: { host: p.host, port: Number(p.port), user: p.username, pass: secret.password, from: m.from }, lookup: guardedLookup(), starttls: Number(p.port) !== 465, timeoutMs: 15000 });
  return r?.sent ? r : { ...r, reason: safeReason(r?.reason, [secret.password]) };
}
