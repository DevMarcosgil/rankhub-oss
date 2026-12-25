// Notification center (jn107, JN-165/149/158/162/264): one row per user per event in crm_notifications, shown by the
// top-bar bell and /crm/notifications. Per-user prefs per kind (crm_notification_prefs; no row = in-app on, email off).
// Email copies go to OUR users only, over SMTP when it is configured. That is internal mail, so it is not behind the
// customer-email switch (outbound_email); it is never sent to a contact.
//
// notify(scope, userIds, { kind, title, body, url }) is the entry point for other batches. Pass { db } from inside a
// transaction: rows join it, and the email goes out only after commit.
import { q } from '../db.js';
import { config } from '../config.js';
import { sendMail, isConfigured } from '../integrations/mail.js';
import { NOTIFICATION_KINDS, KIND_LABELS, parseMentions, matchMentions, offByDefault } from './comm-rules.js';
import { can as teamCan, maskMoneyText } from '../field/team.js'; // #83: no $ in a notification for a role without money.view
import { queuePush } from './push.js'; // push notifications (127): each new row also goes to the user's devices

export { NOTIFICATION_KINDS, KIND_LABELS };
const reader = { all: q, get: async (s, p) => (await q(s, p))[0] || null, run: q };
const safeUrl = (u) => (typeof u === 'string' && u.startsWith('/') && !u.startsWith('//') && !/[\r\n\\]/.test(u) ? u.slice(0, 500) : '');
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// The in-app page prints title and body with <%= . This is the HTML copy of the same email, escaped the same way.
export function notificationEmailHtml(title, body) {
  return `<p>${escapeHtml(title)}</p>${body ? `<p>${escapeHtml(body).replace(/\n/g, '<br>')}</p>` : ''}`;
}
// One line. A CR or LF in a title must not start a second header (Bcc, for example).
export function notificationSubject(kindLabel, title) {
  const line = (s) => String(s ?? '').replace(/\r|\n/g, ' ').replace(/\s+/g, ' ').trim();
  return `[${line(kindLabel)}] ${line(title).slice(0, 200)}`;
}

// Tests swap the mailer so no socket is opened.
let mailer = sendMail; let mailReady = isConfigured;
export function setNotificationMailer(fn, { configured } = {}) { mailer = fn || sendMail; mailReady = configured === undefined ? isConfigured : () => !!configured; }

export async function notify(scope, userIds, { kind, title, body = '', url = '' } = {}, { db = null, forceEmail = false } = {}) { // forceEmail (W4.2 GHL-540): a workflow step asked for an email copy to these team members whatever their own switch says
  if (!NOTIFICATION_KINDS.includes(kind)) throw new Error(`Unknown notification kind ${kind}`);
  const ids = [...new Set((userIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length || !title) return { notified: 0, emailed: 0 };
  const d = db || reader;
  const users = await d.all(`SELECT id, email, name FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]);
  if (!users.length) return { notified: 0, emailed: 0 };
  const prefs = new Map((await d.all(`SELECT user_id, in_app, email FROM crm_notification_prefs WHERE workspace_id=? AND kind=? AND user_id IN (${users.map(() => '?').join(',')})`, [scope.workspaceId, kind, ...users.map((u) => u.id)])).map((p) => [p.user_id, p]));
  const t = String(title).replace(/\s+/g, ' ').slice(0, 200); const b = String(body || '').slice(0, 1000); const link = safeUrl(url);
  // #83: every notification (Job Log and note @mentions, messages, workflow notices, task titles) may quote an amount.
  // A recipient without money.view gets the title, body and email copy with every $ amount masked, and no link that
  // would itself carry one. Checked per recipient, as that user.
  const moneyOk = new Map();
  for (const u of users) moneyOk.set(u.id, await teamCan({ workspaceId: scope.workspaceId, projectId: scope.projectId ?? null, userId: u.id }, 'money.view', db).catch(() => false)); // through the caller's transaction, if any
  const view = (u) => (moneyOk.get(u.id) ? { t, b, link } : { t: maskMoneyText(t), b: maskMoneyText(b), link: maskMoneyText(link) === link ? link : '' });
  let notified = 0; const mail = []; const rowIds = [];
  for (const u of users) {
    const p = prefs.get(u.id) || { in_app: offByDefault(kind) ? 0 : 1, email: 0 }; // 262: the five iPhone-app kinds start off
    let rowId = null;
    const v = view(u);
    if (p.in_app) { rowId = (await d.run('INSERT INTO crm_notifications (workspace_id, project_id, user_id, kind, title, body, url) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId ?? null, u.id, kind, v.t, v.b, v.link])).insertId; notified++; rowIds.push(rowId); }
    if ((p.email || forceEmail) && u.email) mail.push({ to: u.email, rowId, ...v });
  }
  const send = async () => {
    if (!mail.length || !mailReady()) return 0;
    let sent = 0;
    for (const m of mail) {
      const text = `${m.t}\n\n${m.b}${m.link ? `\n\nOpen: ${config.appUrl}${m.link}` : ''}\n\nChange what you get by email: ${config.appUrl}/crm/notifications#prefs`;
      const r = await mailer({ to: m.to, subject: notificationSubject(KIND_LABELS[kind], m.t), text, html: notificationEmailHtml(m.t, m.b) }).catch((e) => ({ sent: false, reason: e.message }));
      if (r?.sent) { sent++; if (m.rowId) await q('UPDATE crm_notifications SET emailed_at=CURRENT_TIMESTAMP(3) WHERE id=?', [m.rowId]); }
    }
    return sent;
  };
  // Push: one queued job per notify() call, after commit (the job reads the rows); never blocks or fails the call.
  if (db?.after) { if (rowIds.length) db.after(() => queuePush(scope.workspaceId, rowIds)); db.after(send); return { notified, emailed: mail.length }; }
  if (rowIds.length) await queuePush(scope.workspaceId, rowIds);
  return { notified, emailed: await send() };
}

// Owners and admins of the workspace: the fallback audience when nobody is assigned.
export async function managers(workspaceId, db = null) {
  return (await (db || reader).all("SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND role IN ('owner','admin') ORDER BY id LIMIT 50", [workspaceId])).map((r) => r.id);
}

// @mentions in a note: resolve against this workspace's users and notify each one (not the author).
// permission: only users who hold it are notified (a Job Log mention needs jobs.view: a role that cannot open the job
// must not get its text in a notification).
export async function notifyMentions(db, scope, text, { title, url, permission = null }) {
  const tokens = parseMentions(text);
  if (!tokens.length) return [];
  const users = await (db || reader).all('SELECT id, name, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL LIMIT 500', [scope.workspaceId]);
  let ids = matchMentions(tokens, users).filter((id) => id !== scope.userId);
  if (permission) {
    const keep = [];
    for (const id of ids) if (await teamCan({ workspaceId: scope.workspaceId, projectId: scope.projectId ?? null, userId: id }, permission, db).catch(() => false)) keep.push(id);
    ids = keep;
  }
  if (ids.length) await notify(scope, ids, { kind: 'mention', title, body: String(text).slice(0, 300), url }, { db });
  return ids;
}

// ---------- the center ----------
export async function listNotifications(user, { unreadOnly = false, limit = 50 } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  return q(`SELECT n.*, p.name AS project_name FROM crm_notifications n LEFT JOIN projects p ON p.id=n.project_id AND p.workspace_id=n.workspace_id
    WHERE n.workspace_id=? AND n.user_id=?${unreadOnly ? ' AND n.read_at IS NULL' : ''} ORDER BY n.id DESC LIMIT ${n}`, [user.workspaceId, user.userId]);
}
export async function unreadCount(user) {
  return Number((await q('SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND user_id=? AND read_at IS NULL', [user.workspaceId, user.userId]))[0].n);
}
export async function markRead(user, { id, all } = {}) {
  if (all) return { marked: (await q('UPDATE crm_notifications SET read_at=CURRENT_TIMESTAMP(3) WHERE workspace_id=? AND user_id=? AND read_at IS NULL', [user.workspaceId, user.userId])).affectedRows };
  const nid = Number(id);
  if (!Number.isSafeInteger(nid) || nid <= 0) return { marked: 0 };
  return { marked: (await q('UPDATE crm_notifications SET read_at=COALESCE(read_at, CURRENT_TIMESTAMP(3)) WHERE id=? AND workspace_id=? AND user_id=?', [nid, user.workspaceId, user.userId])).affectedRows };
}
export async function getPrefs(user) {
  const rows = await q('SELECT kind, in_app, email, push, sms FROM crm_notification_prefs WHERE workspace_id=? AND user_id=?', [user.workspaceId, user.userId]);
  // 262: Phone = push to the iPhone app and to browsers. push NULL = the kind's default (on, except the five iPhone-app kinds).
  return NOTIFICATION_KINDS.map((k) => {
    const r = rows.find((x) => x.kind === k);
    const dflt = !offByDefault(k);
    return { kind: k, label: KIND_LABELS[k], in_app: r ? !!r.in_app : dflt, email: r ? !!r.email : false, push: r && r.push != null ? !!Number(r.push) : dflt, sms: !!(r && Number(r.sms)) }; // lane I: Text is stored; delivery needs a texting provider
  });
}
// input: in_app_<kind> / email_<kind> / push_<kind> checkboxes; every kind is written so an unchecked box means off.
export async function savePrefs(user, input) {
  const on = (v) => (['1', 'on', 'true', true].includes(v) ? 1 : 0);
  // 262: only a form that carries the Phone column (hidden prefs_push=1) may change Phone. A caller that posts the old
  // two-column form (a cached page, an API action) keeps each kind's current Phone value (NULL = the kind's default).
  const withPush = input.prefs_push != null;
  const withSms = input.prefs_sms != null; // lane I: the Text column, same rule as Phone
  for (const k of NOTIFICATION_KINDS) {
    await q(`INSERT INTO crm_notification_prefs (user_id, kind, workspace_id, in_app, email, push, sms) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE in_app=VALUES(in_app), email=VALUES(email), ${withPush ? 'push=VALUES(push), ' : ''}${withSms ? 'sms=VALUES(sms), ' : ''}workspace_id=VALUES(workspace_id)`,
      [user.userId, k, user.workspaceId, on(input[`in_app_${k}`]), on(input[`email_${k}`]), withPush ? on(input[`push_${k}`]) : null, withSms ? on(input[`sms_${k}`]) : null]);
  }
  return { saved: true };
}
// Lane I (RX-w6-06): switch one whole channel off (or on) for every kind in one step. Other channels keep their values.
const CHANNEL_COLUMN = { in_app: 'in_app', email: 'email', push: 'push', sms: 'sms' };
export async function setChannelAll(user, channel, on) {
  const col = CHANNEL_COLUMN[channel];
  if (!col) throw Object.assign(new Error('Channel must be one of: in_app, email, push, sms'), { crm: true, statusCode: 400 });
  const cur = await getPrefs(user);
  for (const p of cur) {
    const v = { in_app: p.in_app ? 1 : 0, email: p.email ? 1 : 0, push: p.push ? 1 : 0, sms: p.sms ? 1 : 0, [col]: on ? 1 : 0 };
    await q('INSERT INTO crm_notification_prefs (user_id, kind, workspace_id, in_app, email, push, sms) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE in_app=VALUES(in_app), email=VALUES(email), push=VALUES(push), sms=VALUES(sms), workspace_id=VALUES(workspace_id)',
      [user.userId, p.kind, user.workspaceId, v.in_app, v.email, v.push, v.sms]);
  }
  return { channel, on: !!on, kinds: cur.length };
}
