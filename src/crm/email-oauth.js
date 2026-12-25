// Connect Email wizard: one-click Google / Microsoft sending connections (authorization-code flow, send scope
// only). A connected account becomes a row in the workspace's existing provider chain (crm_email_providers,
// kind 'google' | 'microsoft'); the tokens are sealed on that row with the same vault binding the SMTP and
// Mailgun secrets use (email-providers.js), and are never rendered back. Sends go through the provider APIs
// (Gmail messages.send / Graph sendMail) from sendVia in email-providers.js, so every message still passes the
// email-out.js gate chain — this file only knows how to hand one message to Google or Microsoft.
// App credentials come from the environment (EMAIL_OAUTH_GOOGLE_CLIENT_ID / _SECRET, EMAIL_OAUTH_MICROSOFT_*);
// with none set the wizard card says "not configured yet" instead of offering a dead button. http is injectable
// (setOAuthHttp) so tests never reach a network. Mirrors src/crm/mailbox-oauth.js, which is the same flow for
// reading a personal mailbox.
import { q } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { tx, fail, activity } from './store.js';
import { mimeBody, headerText } from '../integrations/mail.js';
import { MAX_PROVIDERS, safeReason } from './email-rules-w22.js';

export const OAUTH_KINDS = ['google', 'microsoft'];
const DEFS = {
  google: { label: 'Gmail / Google Workspace', dialog: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', scope: 'https://www.googleapis.com/auth/gmail.send openid email', profileUrl: 'https://openidconnect.googleapis.com/v1/userinfo', creds: () => config.emailOAuth?.google || {} },
  microsoft: { label: 'Outlook / Microsoft 365', dialog: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', scope: 'https://graph.microsoft.com/Mail.Send offline_access openid email', profileUrl: 'https://graph.microsoft.com/v1.0/me', creds: () => config.emailOAuth?.microsoft || {} },
};
export const oauthKind = (k) => (DEFS[String(k || '').toLowerCase()] ? String(k).toLowerCase() : null);
export const oauthLabel = (kind) => DEFS[kind]?.label || kind;
export const oauthReady = (kind) => { const c = DEFS[kind]?.creds() || {}; return !!(c.clientId && c.clientSecret); };
export const oauthRedirectUri = (kind) => `${config.appUrl}/email-wizard/callback/${kind}`;
// The same binding email-providers.js seals provider secrets with (kept in step deliberately: one row, one key).
const binding = (workspaceId, id) => `crm_email_provider:${workspaceId}:${id}`;

let httpImpl = null;
export function setOAuthHttp(fn) { httpImpl = fn || null; }
const http = (url, opts) => (httpImpl || fetch)(url, opts);

const notReady = (kind) => `${DEFS[kind].label} sign-in isn't set up on this server yet (the app keys are not set). Use Advanced (SMTP / Mailgun) instead, or ask the server owner to add them.`;

export function oauthDialogUrl(kind, state) {
  const def = DEFS[kind]; if (!def) fail(404, 'Unknown provider');
  if (!oauthReady(kind)) fail(409, notReady(kind));
  const c = def.creds();
  const u = new URL(def.dialog);
  u.searchParams.set('client_id', c.clientId);
  u.searchParams.set('redirect_uri', oauthRedirectUri(kind));
  u.searchParams.set('state', state);
  u.searchParams.set('scope', def.scope);
  u.searchParams.set('response_type', 'code');
  if (kind === 'google') { u.searchParams.set('access_type', 'offline'); u.searchParams.set('prompt', 'consent'); }
  return u.toString();
}

async function tokenPost(kind, params) {
  const def = DEFS[kind]; const c = def.creds();
  const res = await http(def.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) fail(502, `${def.label} answered ${res.status} at the sign-in step`);
  return j;
}

// Save (or refresh) the provider row for one connected account. One row per workspace + kind + account.
export async function saveOAuthProvider(scope, kind, accountEmail, tokens) {
  const email = String(accountEmail || '').trim().toLowerCase();
  if (!DEFS[kind] || !email.includes('@')) fail(400, 'That sign-in did not say which account it was');
  return tx(async (db) => {
    const have = await db.get('SELECT id FROM crm_email_providers WHERE workspace_id=? AND kind=? AND username=? FOR UPDATE', [scope.workspaceId, kind, email]);
    let id = have?.id;
    if (!have) {
      const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_email_providers WHERE workspace_id=?', [scope.workspaceId])).n);
      if (n >= MAX_PROVIDERS) fail(400, `Use up to ${MAX_PROVIDERS} sending providers`);
      const top = Number((await db.get('SELECT COALESCE(MAX(priority),0) AS p FROM crm_email_providers WHERE workspace_id=?', [scope.workspaceId])).p);
      const r = await db.run('INSERT INTO crm_email_providers (workspace_id, kind, label, host, port, username, domain, region, from_email, priority, enabled, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, kind, `${DEFS[kind].label} (${email})`, '', 0, email, '', 'us', email, top + 1, 1, scope.userId ?? null]);
      id = r.insertId;
    } else {
      await db.run("UPDATE crm_email_providers SET from_email=?, enabled=1, status='untested', last_error='' WHERE id=? AND workspace_id=?", [email, id, scope.workspaceId]);
    }
    await db.run('UPDATE crm_email_providers SET secret=? WHERE id=? AND workspace_id=?', [JSON.stringify(seal({ oauth: tokens }, binding(scope.workspaceId, id))), id, scope.workspaceId]);
    await activity(db, scope, 'email_provider.connected', id, `${kind}: ${email}`);
    return { id: Number(id), account_email: email };
  });
}

export function openOAuthTokens(row) {
  try { return unseal(JSON.parse(row.secret), binding(row.workspace_id, row.id)).oauth || null; } catch { return null; }
}

/** Callback side: swap the code, read the account's address from the provider, save the provider row. */
export async function completeOAuthConnect(scope, kind, code) {
  const def = DEFS[kind]; if (!def) fail(404, 'Unknown provider');
  if (!oauthReady(kind)) fail(409, notReady(kind));
  if (!code) fail(400, 'The sign-in did not come back with a code. Start again from the Connect Email wizard.');
  const c = def.creds();
  const j = await tokenPost(kind, { grant_type: 'authorization_code', code, redirect_uri: oauthRedirectUri(kind), client_id: c.clientId, client_secret: c.clientSecret });
  const pres = await http(def.profileUrl, { headers: { Authorization: `Bearer ${j.access_token}` } });
  const pj = await pres.json().catch(() => ({}));
  if (!pres.ok) fail(502, `${def.label} answered ${pres.status} at the profile step`);
  const address = String(pj.email || pj.mail || pj.userPrincipalName || '').trim().toLowerCase();
  if (!address || !address.includes('@')) fail(400, `${def.label} did not say which account that was`);
  const tokens = { provider: kind, access_token: j.access_token, refresh_token: j.refresh_token || '', expires_at: Date.now() + (Number.isFinite(Number(j.expires_in)) ? Number(j.expires_in) : 3600) * 1000 };
  return saveOAuthProvider(scope, kind, address, tokens);
}

// A usable access token for one send: refresh first when the saved one is stale, and seal the rotated tokens back.
async function freshTokens(row, tokens) {
  if (tokens.access_token && Number(tokens.expires_at || 0) > Date.now() + 60000) return tokens;
  if (!tokens.refresh_token) fail(400, 'The saved sign-in has expired and cannot be renewed. Connect the account again from the Connect Email wizard.');
  const c = DEFS[row.kind].creds();
  const j = await tokenPost(row.kind, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: c.clientId, client_secret: c.clientSecret });
  const next = { ...tokens, access_token: j.access_token, refresh_token: j.refresh_token || tokens.refresh_token, expires_at: Date.now() + (Number.isFinite(Number(j.expires_in)) ? Number(j.expires_in) : 3600) * 1000 };
  await q('UPDATE crm_email_providers SET secret=? WHERE id=? AND workspace_id=?', [JSON.stringify(seal({ oauth: next }, binding(row.workspace_id, row.id))), row.id, row.workspace_id]);
  return next;
}

function mimeMessage(msg) {
  const { contentType, body } = mimeBody({ text: msg.text || '', html: msg.html || '', attachments: msg.attachments || [] });
  const from = msg.fromName ? `${headerText(msg.fromName)} <${msg.from}>` : msg.from;
  const lines = [`From: ${from}`, `To: ${[].concat(msg.to || []).join(', ')}`];
  if ([].concat(msg.cc || []).length) lines.push(`Cc: ${[].concat(msg.cc).join(', ')}`);
  if ([].concat(msg.bcc || []).length) lines.push(`Bcc: ${[].concat(msg.bcc).join(', ')}`);
  lines.push(`Subject: ${headerText(String(msg.subject || '').replace(/[\r\n]+/g, ' '))}`);
  if (msg.replyTo) lines.push(`Reply-To: ${msg.replyTo}`);
  if (msg.messageId) lines.push(`Message-ID: <${msg.messageId}>`);
  for (const [k, v] of Object.entries(msg.headers || {})) if (/^[A-Za-z][A-Za-z0-9-]{0,60}$/.test(k)) lines.push(`${k}: ${headerText(String(v).replace(/[\r\n]+/g, ' '))}`);
  lines.push('MIME-Version: 1.0', `Content-Type: ${contentType}`, '', body);
  return lines.join('\r\n');
}

// One message out through the connected account's own API. Called by sendVia (email-providers.js) inside the
// email-out.js chain, so consent, quiet hours, caps and unsubscribe have already been checked by then.
export async function sendOAuthMessage(msg, row) {
  const saved = openOAuthTokens(row);
  if (!saved) return { sent: false, reason: 'The saved sign-in could not be read. Connect the account again from the Connect Email wizard.' };
  let tokens;
  try { tokens = await freshTokens(row, saved); } catch (e) { return { sent: false, reason: safeReason(e.message, [saved.access_token, saved.refresh_token]) }; }
  const auth = { Authorization: `Bearer ${tokens.access_token}` };
  try {
    if (row.kind === 'google') {
      const raw = Buffer.from(mimeMessage(msg), 'utf8').toString('base64url');
      const res = await http('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }) });
      const j = await res.json().catch(() => ({}));
      if (res.ok) return { sent: true, response: `Google accepted the message${j.id ? ` (${j.id})` : ''}` };
      return { sent: false, reason: `Google ${res.status}: ${safeReason(JSON.stringify(j).slice(0, 300), [tokens.access_token])}` };
    }
    const recipients = (list) => [].concat(list || []).filter(Boolean).map((address) => ({ emailAddress: { address } }));
    const payload = {
      message: {
        subject: String(msg.subject || ''),
        body: { contentType: msg.html ? 'HTML' : 'Text', content: msg.html || msg.text || '' },
        toRecipients: recipients(msg.to), ccRecipients: recipients(msg.cc), bccRecipients: recipients(msg.bcc),
        ...(msg.replyTo ? { replyTo: recipients(msg.replyTo) } : {}),
        attachments: (msg.attachments || []).filter((a) => a?.filename).map((a) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: String(a.filename).replace(/["\r\n]/g, '_'), contentType: a.contentType || 'application/octet-stream', contentBytes: (Buffer.isBuffer(a.content) ? a.content : Buffer.from(String(a.content ?? ''))).toString('base64') })),
      },
      saveToSentItems: true,
    };
    const res = await http('https://graph.microsoft.com/v1.0/me/sendMail', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    if (res.ok) return { sent: true, response: 'Microsoft accepted the message' };
    const t = await res.text().catch(() => '');
    return { sent: false, reason: `Microsoft ${res.status}: ${safeReason(t, [tokens.access_token])}` };
  } catch (e) { return { sent: false, reason: safeReason(e.message, [tokens.access_token]) }; }
}
