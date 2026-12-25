// Custom membership welcome email with login details (GHL parity W4.1, D-A3-071).
// Member logins in RankHub have no password: a member opens a personal sign-in link (/share/member/<token>, src/memberships/members.js;
// only the token's SHA-256 is stored). So the "login details" in this email are that link, never a password. The welcome link lives at
// most WELCOME_LINK_DAYS days (or the portal's own link life when that is shorter) and staff can turn it off from the member's page like
// any other link. The text is the owner's template (Memberships > Settings) with {{name}} {{portal_name}} {{login_link}} {{expires}}.
// The email goes through queueMoneyMessage: consent and the workspace's Outbound email switch apply, and while that switch is off it is a
// blocked draft in the contact's conversation, exactly like every other customer message. Off by default (mem_settings.welcome_email = 0).
import { config } from '../config.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { normalizeAddress } from '../crm/messaging.js';
import { queueMoneyMessage } from '../crm/pay-messages.js';

export const WELCOME_LINK_DAYS = 7;
export const DEFAULT_SUBJECT = 'Welcome to {{portal_name}}';
export const DEFAULT_BODY = 'Hi {{name}},\n\nYour access is ready. Open your member area with your personal sign-in link:\n{{login_link}}\n\nThe link is yours alone and works until {{expires}}. There is no password to remember. If it stops working, reply to this email and we will send a new one.';

// Pure. Unknown {{tokens}} are removed; a value is inserted as plain text.
export function renderWelcome(template, vars) {
  return String(template ?? '').replace(/\{\{\s*([a-z_]{1,20})\s*\}\}/gi, (m, k) => (Object.hasOwn(vars, k.toLowerCase()) ? String(vars[k.toLowerCase()] ?? '') : ''));
}
export const welcomeDays = (linkDays) => Math.max(1, Math.min(WELCOME_LINK_DAYS, Number(linkDays) || WELCOME_LINK_DAYS));

// S-086 (Batch P, flag on only): the project's verified portal domain, when one is assigned - portal links are built on
// it instead of the app address. With the flag off, or no domain assigned, the app address is used, as before.
export async function portalBase(db, scope) {
  if (!config.crm.membersPortalDomain) return config.appUrl;
  const d = await db.get("SELECT domain FROM site_domains WHERE workspace_id=? AND project_id=? AND portal=1 AND status='verified' ORDER BY id LIMIT 1", [scope.workspaceId, scope.projectId]);
  return d ? `https://${d.domain}` : config.appUrl;
}

// Inside the grant's transaction. member: a mem_members row. Never throws for a missing contact, address or consent: it reports why.
export async function sendWelcome(db, scope, member, st) {
  if (!st || !Number(st.welcome_email)) return { sent: false, reason: 'off' };
  if (member.contact_id == null) return { sent: false, reason: 'no contact' };
  const c = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [member.contact_id, scope.workspaceId, scope.projectId]);
  if (!c || !normalizeAddress('email', c.email)) return { sent: false, reason: 'no email address' };
  const token = newHexToken();
  const days = welcomeDays(st.link_days);
  const expires = new Date(Date.now() + days * 86400000);
  const ins = await db.run('INSERT INTO mem_member_links (workspace_id, project_id, member_id, token_hash, token_hint, expires_at, created_by) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, member.id, hashToken(token), tokenHint(token), expires, scope.userId ?? null]);
  const vars = { name: member.display_name || c.name || 'there', portal_name: st.portal_name || 'your member area', login_link: `${await portalBase(db, scope)}/share/member/${token}`, expires: expires.toISOString().slice(0, 10) };
  const subject = renderWelcome(st.welcome_subject || DEFAULT_SUBJECT, vars).slice(0, 200);
  const body = renderWelcome(st.welcome_body || DEFAULT_BODY, vars);
  const m = await queueMoneyMessage(db, scope, c, { channel: 'email', subject, body });
  if (m.status === 'skipped') { // opted out: nobody receives the link, so it must not stay valid
    await db.run('UPDATE mem_member_links SET revoked_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [ins.insertId, scope.workspaceId, scope.projectId]);
    return { sent: false, reason: m.reason };
  }
  return { sent: m.status === 'queued', drafted: m.status === 'drafted', reason: m.reason || '', message_id: m.message_id };
}

// GHL-226 (Batch P): the sign-in link a member asked for on the portal sign-in page. Same guarded path and the same
// revoke-on-skip rule as the welcome email; the words are the sign-in defaults (the page's own request is the intent,
// so this runs even when the automatic welcome email is off - the caller checks the sign-in method switch, S-091).
export const LOGIN_SUBJECT = 'Your sign-in link for {{portal_name}}';
export const LOGIN_BODY = 'Hi {{name}},\n\nHere is your sign-in link for {{portal_name}}:\n{{login_link}}\n\nThe link is yours alone and works until {{expires}}. There is no password to remember.';
export async function sendLoginLink(db, scope, member, st) {
  if (member.contact_id == null) return { sent: false, reason: 'no contact' };
  const c = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [member.contact_id, scope.workspaceId, scope.projectId]);
  if (!c || !normalizeAddress('email', c.email)) return { sent: false, reason: 'no email address' };
  const token = newHexToken();
  const days = welcomeDays(st.link_days);
  const expires = new Date(Date.now() + days * 86400000);
  const ins = await db.run('INSERT INTO mem_member_links (workspace_id, project_id, member_id, token_hash, token_hint, expires_at, created_by) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, member.id, hashToken(token), tokenHint(token), expires, scope.userId ?? null]);
  const vars = { name: member.display_name || c.name || 'there', portal_name: st.portal_name || 'your member area', login_link: `${await portalBase(db, scope)}/share/member/${token}`, expires: expires.toISOString().slice(0, 10) };
  const subject = renderWelcome(LOGIN_SUBJECT, vars).slice(0, 200);
  const body = renderWelcome(LOGIN_BODY, vars);
  const m = await queueMoneyMessage(db, scope, c, { channel: 'email', subject, body });
  if (m.status === 'skipped') {
    await db.run('UPDATE mem_member_links SET revoked_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [ins.insertId, scope.workspaceId, scope.projectId]);
    return { sent: false, reason: m.reason };
  }
  return { sent: m.status === 'queued', drafted: m.status === 'drafted', reason: m.reason || '', message_id: m.message_id };
}
