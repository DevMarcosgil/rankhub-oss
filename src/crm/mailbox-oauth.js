// src/crm/mailbox-oauth.js — Batch R2 D-A2-020: one-click Gmail / Outlook sign-in for a personal mailbox.
// The flow mirrors src/social/login.js: app credentials come from the environment (GOOGLE_MAILBOX_CLIENT_ID /
// GOOGLE_MAILBOX_CLIENT_SECRET, MS_MAILBOX_CLIENT_ID / MS_MAILBOX_CLIENT_SECRET); with none set the flow answers
// "not configured" — the code is complete, the keys are the operator's, and Google's restricted-scope review for the
// Gmail IMAP scope is the owner's step. Behind CRM_MAILBOX_OAUTH (and the mailbox itself needs CRM_PERSONAL_INBOX).
// Tokens are sealed in the mailbox row's secret with the same binding as an app password and are never rendered back.
// The mailbox is then read by the ordinary poll (personal-mailbox.js) over IMAP XOAUTH2; an expired access token is
// refreshed from the sealed refresh token. http is injectable so tests never reach a network.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { fail, activity, tx } from './store.js';
import { MAX_MAILBOXES_PER_USER } from './personal-mailbox.js';

export const MAILBOX_PROVIDERS = {
  google: { label: 'Gmail', host: 'imap.gmail.com', appId: () => process.env.GOOGLE_MAILBOX_CLIENT_ID || '', appSecret: () => process.env.GOOGLE_MAILBOX_CLIENT_SECRET || '',
    dialog: 'https://accounts.google.com/o/oauth2/v2/auth', tokenUrl: 'https://oauth2.googleapis.com/token', scope: 'https://mail.google.com/', profileUrl: 'https://openidconnect.googleapis.com/v1/userinfo' },
  microsoft: { label: 'Outlook', host: 'outlook.office365.com', appId: () => process.env.MS_MAILBOX_CLIENT_ID || '', appSecret: () => process.env.MS_MAILBOX_CLIENT_SECRET || '',
    dialog: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', scope: 'https://outlook.office.com/IMAP.AccessAsUser.All offline_access', profileUrl: 'https://graph.microsoft.com/v1.0/me' },
};
export const mailboxOauthOn = () => !!config.crm?.mailboxOauth;
export const mailboxProviderReady = (p) => !!(MAILBOX_PROVIDERS[p]?.appId() && MAILBOX_PROVIDERS[p]?.appSecret());
export const mailboxRedirectUri = (p) => `${config.appUrl}/mailbox/login/${p}/callback`;
const binding = (workspaceId, userId, address) => `crm_user_mailbox:${workspaceId}:${userId}:${address}`; // the personal-mailbox binding

export function mailboxDialogUrl(p, state) {
  const prov = MAILBOX_PROVIDERS[p]; if (!prov) fail(404, 'Unknown provider');
  if (!mailboxProviderReady(p)) fail(409, `${prov.label} sign-in is not configured on this server (the app id and secret are not set). Connect with an app password instead, or ask the operator to set them.`);
  const u = new URL(prov.dialog);
  u.searchParams.set('client_id', prov.appId()); u.searchParams.set('redirect_uri', mailboxRedirectUri(p)); u.searchParams.set('state', state);
  u.searchParams.set('scope', prov.scope); u.searchParams.set('response_type', 'code');
  if (p === 'google') { u.searchParams.set('access_type', 'offline'); u.searchParams.set('prompt', 'consent'); }
  return u.toString();
}

async function tokenPost(p, params, http) {
  const prov = MAILBOX_PROVIDERS[p];
  const res = await http(prov.tokenUrl, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) fail(502, `${prov.label} answered ${res.status} at the token step`);
  return j;
}
const sealTokens = (scope, address, tokens) => JSON.stringify(seal({ oauth: tokens }, binding(scope.workspaceId, scope.userId, address)));
export function openTokens(box) { try { return unseal(JSON.parse(box.secret), binding(box.workspace_id, box.user_id, box.address)).oauth || null; } catch { return null; } }

/** Callback: swap the code, read the account's address from the provider, save the mailbox (auth_type 'oauth'). */
export async function completeMailboxLogin(scope, provider, code, { http = fetch } = {}) {
  if (!mailboxOauthOn()) fail(404, 'Mailbox sign-in is not turned on for this install.');
  const prov = MAILBOX_PROVIDERS[provider]; if (!prov) fail(404, 'Unknown provider');
  const j = await tokenPost(provider, { grant_type: 'authorization_code', code, redirect_uri: mailboxRedirectUri(provider), client_id: prov.appId(), client_secret: prov.appSecret() }, http);
  const pres = await http(prov.profileUrl, { headers: { Authorization: `Bearer ${j.access_token}` } });
  const pj = await pres.json().catch(() => ({}));
  if (!pres.ok) fail(502, `${prov.label} answered ${pres.status} at the profile step`);
  const address = String(pj.email || pj.mail || pj.userPrincipalName || '').trim().toLowerCase();
  if (!address || !address.includes('@')) fail(400, `${prov.label} did not say which mailbox that was`);
  const tokens = { provider, access_token: j.access_token, refresh_token: j.refresh_token || '', expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  const sealed = sealTokens(scope, address, tokens);
  const out = await tx(async (db) => {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_user_mailboxes WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId ?? 0])).n);
    const have = await db.get('SELECT id FROM crm_user_mailboxes WHERE workspace_id=? AND user_id=? AND address=? FOR UPDATE', [scope.workspaceId, scope.userId ?? 0, address]);
    if (!have && n >= MAX_MAILBOXES_PER_USER) fail(400, `Connect up to ${MAX_MAILBOXES_PER_USER} mailboxes`);
    if (have) { await db.run("UPDATE crm_user_mailboxes SET host=?, port=993, username=?, secret=<redacted>, auth_type='oauth', status='active', last_error='' WHERE id=? AND workspace_id=?", [prov.host, address, sealed, have.id, scope.workspaceId]); return { id: have.id, address }; }
    const r = await db.run("INSERT INTO crm_user_mailboxes (workspace_id, project_id, user_id, address, host, port, username, secret, auth_type) VALUES (?,?,?,?,?,993,?,?, 'oauth')", [scope.workspaceId, scope.projectId, scope.userId ?? 0, address, prov.host, address, sealed]);
    await activity(db, scope, 'mailbox.connected', r.insertId, address);
    return { id: r.insertId, address };
  });
  return out;
}

/** A fresh access token for an OAuth mailbox (refresh grant); the rotated tokens are sealed back onto the row. */
export async function refreshMailboxToken(box, { http = fetch } = {}) {
  const tokens = openTokens(box);
  if (!tokens?.refresh_token) fail(400, 'This mailbox has no refresh token; sign in again');
  const prov = MAILBOX_PROVIDERS[tokens.provider]; if (!prov) fail(400, 'Unknown provider on this mailbox');
  const j = await tokenPost(tokens.provider, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: prov.appId(), client_secret: prov.appSecret() }, http);
  const next = { ...tokens, access_token: j.access_token, refresh_token: j.refresh_token || tokens.refresh_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  await q('UPDATE crm_user_mailboxes SET secret=? WHERE id=? AND workspace_id=?', [sealTokens({ workspaceId: box.workspace_id, userId: box.user_id }, box.address, next), box.id, box.workspace_id]);
  return next;
}

/** The XOAUTH2 string for one poll of an OAuth mailbox (refreshing first when the access token has expired). */
export async function xoauth2For(box, { http = fetch } = {}) {
  let tokens = openTokens(box);
  if (!tokens) fail(400, 'The saved sign-in could not be read. Connect the mailbox again.');
  if (!tokens.access_token || Number(tokens.expires_at || 0) < Date.now() + 60000) tokens = await refreshMailboxToken(box, { http });
  return `user=${box.username || box.address}\x01auth=Bearer ${tokens.access_token}\x01\x01`;
}
export { binding as mailboxBinding };
