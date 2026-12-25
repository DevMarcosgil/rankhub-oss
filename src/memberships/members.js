// src/memberships/members.js - members, their login links and the portal settings (GHL parity wave 2, lane 10, migrations 284 + 287).
//
// Login: the same shape as every other portal in RankHub (owner, tenant, sub-bid, photo links). A random 32-hex token is shown ONCE when
// staff make the link; only its SHA-256 is stored (src/util/token-hash.js). A link expires (mem_settings.link_days, 1 to 180), can be turned
// off, and stops working at once when the member is blocked, the member's contact is gone, or the portal is switched off. Opening a link
// never asks for or stores a password and nothing here weakens the staff login. Making links is a staff action; nothing is emailed.
import { q, one } from '../db.js';
import { tx, activity, emailOf } from '../crm/store.js';
import * as crm from '../crm/store.js';
import { emitEvent } from '../crm/events.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { bad, clip, idOf, flag, colorOf, httpsUrl, optInt, optId, enumOf, linkExpiry, LINK_RE, MAX_LINK_DAYS, LIVE_GRANT, jsonCol } from './util.js';
import { config } from '../config.js';
import { sendWelcome, sendLoginLink, renderWelcome } from './welcome.js';
import { queueMoneyMessage } from '../crm/pay-messages.js';
import { queueMemberPush } from './push.js';
import { notify as staffNotify, managers as staffManagers } from '../crm/notifications.js';

export const STATUSES = ['active', 'blocked'];
// D-A4-115 (Batch C): the course player themes the portal knows how to paint.
export const PLAYER_THEMES = ['classic', 'dark', 'minimal'];
const LOGIN_EVENT_GAP_MS = 30 * 60 * 1000; // a "User Login" workflow event at most once per half hour per member

// ---------- settings ----------
export const SETTING_DEFAULTS = { enabled: 1, portal_name: '', accent: '#1f3a5f', logo_url: null, welcome_text: null, link_days: 30, welcome_email: 0, welcome_subject: null, welcome_body: null, app_courses: 1, app_communities: 1, app_appointments: 0, favicon_url: null, language: null, login_image_url: null, signin_email: 1, chat_widget_id: null, booking_calendar_id: null, app_billing: 0, notice_subject: null, notice_body: null, fileshare_subject: null, fileshare_body: null,
// Batch C: the result-email admin address (GHL-208) and the course player theme + switches (D-A4-115). Like the
// W8.4 keys, they are read and written only with their own flag on (see settings() / saveSettings()).
  result_admin_email: null, player_theme: null, player_progress: 1, player_outline: 1, player_instructor: 1 };
// The W8.4 keys are part of the settings only with CRM_MEMBERS_PORTAL_W84 on, so a flag-off answer has the pre-existing shape.
// Batch P adds its portal keys to the same family: the sign-in page image and method switch (S-088/S-091), the chat widget
// (D-A4-142), the booking calendar (GHL-730) and the Billing switch (D-A4-144).
export const W84_KEYS = ['app_courses', 'app_communities', 'app_appointments', 'favicon_url', 'language', 'login_image_url', 'signin_email', 'chat_widget_id', 'booking_calendar_id', 'app_billing'];
export async function settings(scope) {
  const r = await one('SELECT * FROM mem_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const out = { ...SETTING_DEFAULTS, ...(r || {}), enabled: r ? Number(r.enabled) : 1 };
  if (!config.crm.membersPortalW84) for (const k of W84_KEYS) delete out[k];
  // Batch C: each new key family is hidden while its own flag is off, like the W8.4 keys above.
  if (!config.crm.membershipResultEmails) delete out.result_admin_email;
  if (!config.crm.membershipPlayerThemes) for (const k of ['player_theme', 'player_progress', 'player_outline', 'player_instructor']) delete out[k];
  return out;
}
// W8.4 (flag CRM_MEMBERS_PORTAL_W84): the per-app switches, favicon and language are read and written only with the flag on. With the
// flag off, they keep their stored values and the portal behaves as before (courses and communities on, appointments off).
const LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
export const appsOf = (st) => (!config.crm.membersPortalW84
  ? { courses: true, communities: true, appointments: false }
  : { courses: !!Number(st.app_courses), communities: !!Number(st.app_communities), appointments: !!Number(st.app_appointments), billing: !!Number(st.app_billing) });
export async function saveSettings(scope, input = {}) {
  const cur = await settings(scope);
  const row = {
    enabled: flag(input.enabled ?? 1),
    portal_name: clip(input.portal_name, 80, 'Portal name'),
    accent: colorOf(input.accent),
    logo_url: httpsUrl(input.logo_url, 'Logo link'),
    welcome_text: clip(input.welcome_text, 400, 'Welcome text') || null,
    link_days: optInt(input.link_days ?? 30, 'Link life (days)', { min: 1, max: MAX_LINK_DAYS }) ?? 30,
    welcome_email: flag(input.welcome_email), // W4.1 D-A3-071
    welcome_subject: clip(input.welcome_subject, 160, 'Welcome email subject') || null,
    welcome_body: clip(input.welcome_body, 4000, 'Welcome email text') || null,
    // S-216 (Batch P): the words of the notice email and the file-shared email. Inert text until D-A4-146 / D-A4-143 use them.
    notice_subject: input.notice_subject === undefined ? cur.notice_subject : clip(input.notice_subject, 160, 'Notice email subject') || null,
    notice_body: input.notice_body === undefined ? cur.notice_body : clip(input.notice_body, 2000, 'Notice email text') || null,
    fileshare_subject: input.fileshare_subject === undefined ? cur.fileshare_subject : clip(input.fileshare_subject, 160, 'File email subject') || null,
    fileshare_body: input.fileshare_body === undefined ? cur.fileshare_body : clip(input.fileshare_body, 2000, 'File email text') || null,
  };
  const cols = Object.keys(row); const vals = Object.values(row);
  // Batch C (flags on only): the result-email admin address (GHL-208) and the player theme + switches (D-A4-115).
  if (config.crm.membershipResultEmails && input.result_admin_email !== undefined) {
    const em = String(input.result_admin_email || '').trim();
    if (em && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) bad('The admin address is not an email address');
    cols.push('result_admin_email'); vals.push(em || null);
  }
  if (config.crm.membershipPlayerThemes) {
    // The settings form carries a player_form marker: with it, an absent checkbox means off, like the other switches.
    const marked = input.player_form !== undefined;
    const sw = (k) => (marked || input[k] !== undefined ? flag(input[k]) : cur[k]);
    const player = {
      player_theme: input.player_theme === undefined ? cur.player_theme : (String(input.player_theme || '').trim() ? enumOf(input.player_theme, PLAYER_THEMES, 'Player theme') : null),
      player_progress: sw('player_progress'),
      player_outline: sw('player_outline'),
      player_instructor: sw('player_instructor'),
    };
    cols.push(...Object.keys(player)); vals.push(...Object.values(player));
  }
  if (config.crm.membersPortalW84) {
    const appsSent = flag(input.apps_form) || ['app_courses', 'app_communities', 'app_appointments', 'app_billing'].some((k) => input[k] !== undefined);
    const w84 = {
      app_courses: appsSent ? flag(input.app_courses) : cur.app_courses,
      app_communities: appsSent ? flag(input.app_communities) : cur.app_communities,
      app_appointments: appsSent ? flag(input.app_appointments) : cur.app_appointments,
      app_billing: appsSent ? flag(input.app_billing) : cur.app_billing,
      favicon_url: input.favicon_url === undefined ? cur.favicon_url : httpsUrl(input.favicon_url, 'Favicon link'),
      language: input.language === undefined ? cur.language : langOf(input.language),
      login_image_url: input.login_image_url === undefined ? cur.login_image_url : httpsUrl(input.login_image_url, 'Sign-in page image link'),
      signin_email: input.signin_email === undefined ? cur.signin_email : flag(input.signin_email),
      chat_widget_id: input.chat_widget_id === undefined ? cur.chat_widget_id : optId(input.chat_widget_id, 'Chat widget'),
      booking_calendar_id: input.booking_calendar_id === undefined ? cur.booking_calendar_id : optId(input.booking_calendar_id, 'Booking calendar'),
    };
    cols.push(...Object.keys(w84)); vals.push(...Object.values(w84));
  }
  await q(`INSERT INTO mem_settings (workspace_id, project_id, ${cols.join(', ')}) VALUES (?,?,${cols.map(() => '?').join(',')})
    ON DUPLICATE KEY UPDATE ${cols.map((c) => `${c}=VALUES(${c})`).join(', ')}`, [scope.workspaceId, scope.projectId, ...vals]);
  return settings(scope);
}
// W8.4: the member portal's areas, favicon and language, saved on their own so a request that sends only these leaves the rest alone.
// Owner or admin only (the tool layer checks). Refused while the flag is off.
export async function savePortalAreas(scope, input = {}) {
  if (!config.crm.membersPortalW84) bad('The member portal areas are not switched on for this server.', 409);
  const cur = await settings(scope);
  const next = {
    app_courses: input.app_courses === undefined ? cur.app_courses : flag(input.app_courses),
    app_communities: input.app_communities === undefined ? cur.app_communities : flag(input.app_communities),
    app_appointments: input.app_appointments === undefined ? cur.app_appointments : flag(input.app_appointments),
    app_billing: input.app_billing === undefined ? cur.app_billing : flag(input.app_billing),
    favicon_url: input.favicon_url === undefined ? cur.favicon_url : httpsUrl(input.favicon_url, 'Favicon link'),
    language: input.language === undefined ? cur.language : langOf(input.language),
    login_image_url: input.login_image_url === undefined ? cur.login_image_url : httpsUrl(input.login_image_url, 'Sign-in page image link'),
    signin_email: input.signin_email === undefined ? cur.signin_email : flag(input.signin_email),
    chat_widget_id: input.chat_widget_id === undefined ? cur.chat_widget_id : optId(input.chat_widget_id, 'Chat widget'),
    booking_calendar_id: input.booking_calendar_id === undefined ? cur.booking_calendar_id : optId(input.booking_calendar_id, 'Booking calendar'),
  };
  const cols = Object.keys(next);
  await q(`INSERT INTO mem_settings (workspace_id, project_id, ${cols.join(', ')}) VALUES (?,?,${cols.map(() => '?').join(',')})
    ON DUPLICATE KEY UPDATE ${cols.map((c) => `${c}=VALUES(${c})`).join(', ')}`, [scope.workspaceId, scope.projectId, ...Object.values(next)]);
  return settings(scope);
}
function langOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!LANG_RE.test(s)) bad('Language must be a tag such as en or es-MX');
  return s;
}

// ---------- members ----------
const memberRow = (m) => m && ({ ...m, id: Number(m.id), contact_id: m.contact_id == null ? null : Number(m.contact_id) });
export async function readMember(scope, id, db = null) {
  const sql = 'SELECT * FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?';
  const a = [idOf(id, 'Member'), scope.workspaceId, scope.projectId];
  const m = db ? await db.get(sql, a) : await one(sql, a);
  if (!m) bad('Member not found', 404);
  return memberRow(m);
}
// A member always has a CRM contact, so workflow triggers and actions can find the member from the contact alone.
export async function addMember(scope, input = {}, db = null) {
  const run = async (d) => {
    let contact;
    if (input.contact_id != null && input.contact_id !== '') {
      contact = await d.get('SELECT id, name, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
      if (!contact) bad('Contact not found', 404);
    } else {
      const email = emailOf(input.email);
      const name = clip(input.name, 120, 'Name', { min: 1 });
      if (email) contact = await d.get('SELECT id, name, email FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL', [scope.workspaceId, scope.projectId, email]);
      if (!contact) {
        const c = await crm.createContact(d, scope, { name, email, source: 'membership' });
        contact = { id: c.id, name: c.name, email: c.email };
      }
    }
    const existing = await d.get('SELECT * FROM mem_members WHERE project_id=? AND contact_id=? AND workspace_id=?', [scope.projectId, contact.id, scope.workspaceId]);
    if (existing) return { ...memberRow(existing), existed: true };
    const r = await d.run('INSERT INTO mem_members (workspace_id, project_id, contact_id, display_name, email) VALUES (?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, contact.id, String(contact.name || '').slice(0, 120), contact.email || null]);
    await activity(d, scope, 'membership.member_added', r.insertId, contact.name);
    return { ...memberRow(await d.get('SELECT * FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, scope.workspaceId, scope.projectId])), existed: false };
  };
  return db ? run(db) : tx(run);
}
// The member for a contact, made on the spot (workflow actions use this).
export async function memberForContact(db, scope, contactId) {
  const m = await db.get('SELECT * FROM mem_members WHERE project_id=? AND contact_id=? AND workspace_id=?', [scope.projectId, contactId, scope.workspaceId]);
  if (m) return memberRow(m);
  return addMember(scope, { contact_id: contactId }, db);
}
export async function listMembers(scope, { search = '', limit = 200 } = {}) {
  const like = `%${String(search).replace(/[%_\\]/g, '\\$&').slice(0, 60)}%`;
  const rows = await q(`SELECT m.*, (SELECT COUNT(*) FROM mem_access a WHERE a.member_id=m.id AND a.workspace_id=m.workspace_id AND a.status='active' AND ${LIVE_GRANT}) AS grants,
      (SELECT COUNT(*) FROM mem_member_links l WHERE l.member_id=m.id AND l.workspace_id=m.workspace_id AND l.revoked_at IS NULL AND l.expires_at > NOW(3)) AS live_links
    FROM mem_members m WHERE m.workspace_id=? AND m.project_id=? AND (m.display_name LIKE ? OR m.email LIKE ?) ORDER BY m.id DESC LIMIT ?`,
  [scope.workspaceId, scope.projectId, like, like, Math.min(Number(limit) || 200, 500)]);
  return rows.map((m) => ({ ...memberRow(m), grants: Number(m.grants), live_links: Number(m.live_links) }));
}
export async function setMemberStatus(scope, input = {}) {
  return tx(async (db) => {
    const m = await readMember(scope, input.member_id, db);
    const status = String(input.status || '');
    if (!STATUSES.includes(status)) bad('Status must be active or blocked');
    await db.run('UPDATE mem_members SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, m.id, scope.workspaceId, scope.projectId]);
    if (status === 'blocked') await db.run('UPDATE mem_member_links SET revoked_at=NOW(3) WHERE member_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [m.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, `membership.member_${status}`, m.id, m.display_name);
    return { id: m.id, status };
  });
}

// ---------- login links ----------
export async function makeLink(scope, input = {}) {
  return tx(async (db) => {
    const m = await readMember(scope, input.member_id, db);
    if (m.status !== 'active') bad('This member is blocked. Unblock them before making a link.', 409);
    const st = await settings(scope);
    const days = input.days != null && input.days !== '' ? input.days : st.link_days;
    const expires = linkExpiry(days);
    const token = newHexToken();
    await db.run('INSERT INTO mem_member_links (workspace_id, project_id, member_id, token_hash, token_hint, expires_at, created_by) VALUES (?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, m.id, hashToken(token), tokenHint(token), expires, scope.userId ?? null]);
    await activity(db, scope, 'membership.link_made', m.id, `${m.display_name} (login link, ${days} days)`);
    return { member_id: m.id, token, path: `/share/member/${token}`, expires_at: expires.toISOString() };
  });
}
// W8.4: the portal features are off unless CRM_MEMBERS_PORTAL_W84=1.
export function assertW84() { if (!config.crm.membersPortalW84) bad('The member portal features are not switched on for this server.', 409); }
// The contact record's member, made on the spot for a staff grant or a group add (the same as the Members tab does).
// D-A4-136 (Batch C): the member's short profile text, asked for by groups with profile_required on.
export async function saveBio(scope, memberId, bioRaw) {
  const bio = clip(bioRaw, 600, 'Profile', { min: 1 });
  const r = await q('UPDATE mem_members SET bio=? WHERE id=? AND workspace_id=? AND project_id=?', [bio, idOf(memberId, 'Member'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) bad('Member not found', 404);
  return { bio };
}
export async function memberIdForContact(scope, contactId) {
  return tx((db) => memberForContact(db, scope, idOf(contactId, 'Contact')));
}
export async function revokeLinks(scope, input = {}) {
  const m = await readMember(scope, input.member_id);
  const r = await q('UPDATE mem_member_links SET revoked_at=NOW(3) WHERE member_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [m.id, scope.workspaceId, scope.projectId]);
  return { member_id: m.id, revoked: Number(r.affectedRows || 0) };
}

// The one place a token becomes a member. Returns null for a malformed, unknown, expired or revoked token, a blocked member, a deleted
// contact or a portal that is switched off - the route answers all of them with the same 404.
export async function readLink(token) {
  const t = String(token ?? '');
  if (!LINK_RE.test(t)) return null;
  const l = await one('SELECT * FROM mem_member_links WHERE token_hash=? AND revoked_at IS NULL AND expires_at > NOW(3)', [hashToken(t)]);
  if (!l) return null;
  const m = await one('SELECT * FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [l.member_id, l.workspace_id, l.project_id]);
  if (!m || m.status !== 'active') return null;
  if (m.contact_id != null && !(await one('SELECT 1 AS x FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [m.contact_id, l.workspace_id, l.project_id]))) return null;
  const scope = { workspaceId: Number(l.workspace_id), projectId: Number(l.project_id), userId: null };
  const st = await settings(scope);
  if (!st.enabled) return null;
  return { link: l, member: memberRow(m), scope, settings: st, token: t };
}
// Called when a page is opened: counts the use and raises "User Login" at most once per half hour.
export async function touchLogin(ctx) {
  const { link, member, scope } = ctx;
  return tx(async (db) => {
    await db.run('UPDATE mem_member_links SET uses=uses+1, last_used_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [link.id, scope.workspaceId, scope.projectId]);
    const fresh = await db.get('SELECT last_login_at FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [member.id, scope.workspaceId, scope.projectId]);
    const last = fresh?.last_login_at ? new Date(fresh.last_login_at).getTime() : 0;
    if (Date.now() - last < LOGIN_EVENT_GAP_MS) return false;
    await db.run('UPDATE mem_members SET last_login_at=NOW(3), login_count=login_count+1 WHERE id=? AND workspace_id=? AND project_id=?', [member.id, scope.workspaceId, scope.projectId]);
    if (member.contact_id != null) await emitEvent(db, scope, 'user_login', member.contact_id, { member_id: member.id });
    return true;
  });
}

// The notice kinds a member can switch email on or off for (D-A4-146). Callers name their kind; the rest are 'general'.
export const NOTICE_KINDS = [['course', 'Courses'], ['quiz', 'Quizzes'], ['assignment', 'Assignments'], ['certificate', 'Certificates and badges'], ['group', 'Communities'], ['notice', 'Messages from the team'], ['file', 'Files'], ['general', 'Everything else']];
export const noticeKindOf = (k) => (NOTICE_KINDS.some(([x]) => x === k) ? k : 'general');

export async function notify(db, scope, memberId, { title, body = '', href = '', kind = 'general' }) {
  await db.run('INSERT INTO mem_notifications (workspace_id, project_id, member_id, title, body, href) VALUES (?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, memberId, String(title).slice(0, 160), String(body || '').slice(0, 600) || null, String(href || '').slice(0, 200) || null]);
  // Batch P channels off the same write, each behind its own flag and best effort: the portal row above is the record.
  // GHL-230: a web push to the member's devices. D-A4-146: an email through the guarded path, only for a kind the member
  // switched email on for (the S-216 words when the project wrote them).
  if (config.crm.membersPush) { try { await queueMemberPush(scope, memberId, { title, body, href }); } catch { /* a push never blocks a notice */ } }
  if (config.crm.membersNotifyPrefs) { try { await queueNoticeEmail(db, scope, memberId, { title, body, kind: noticeKindOf(kind) }); } catch { /* an email never blocks a notice */ } }
}
// ---------- notice preferences (D-A4-146; the preferences table of D-A4-138) ----------
export async function getPrefs(scope, memberId) {
  const r = await one('SELECT prefs_json FROM mem_member_prefs WHERE member_id=? AND workspace_id=? AND project_id=?', [memberId, scope.workspaceId, scope.projectId]);
  const saved = jsonCol(r?.prefs_json, {});
  const email = {};
  for (const [k] of NOTICE_KINDS) email[k] = saved?.email?.[k] === true;
  return { email };
}
export async function savePrefs(scope, memberId, input = {}) {
  if (!config.crm.membersNotifyPrefs) bad('Notice preferences are not turned on for this install.', 403);
  const m = await readMember(scope, memberId);
  const email = {};
  for (const [k] of NOTICE_KINDS) email[k] = input?.email?.[k] === true || input?.[`email_${k}`] === true || flag(input?.[`email_${k}`]) === 1;
  await q(`INSERT INTO mem_member_prefs (workspace_id, project_id, member_id, prefs_json) VALUES (?,?,?,?)
    ON DUPLICATE KEY UPDATE prefs_json=VALUES(prefs_json)`, [scope.workspaceId, scope.projectId, m.id, JSON.stringify({ email })]);
  return { email };
}
async function queueNoticeEmail(db, scope, memberId, { title, body, kind }) {
  const prefs = await getPrefs(scope, memberId);
  if (!prefs.email[kind]) return { sent: false, reason: 'member has this kind off' };
  const m = await db.get('SELECT * FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [memberId, scope.workspaceId, scope.projectId]);
  if (!m || m.contact_id == null) return { sent: false, reason: 'no contact' };
  const c = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [m.contact_id, scope.workspaceId, scope.projectId]);
  if (!c?.email) return { sent: false, reason: 'no email address' };
  const st = await settings(scope);
  const vars = { name: m.display_name || c.name || 'there', portal_name: st.portal_name || 'your member area', title: String(title), body: String(body || '') };
  const subject = renderWelcome(st.notice_subject || '{{title}}', vars).slice(0, 200);
  const text = renderWelcome(st.notice_body || '{{title}}\n\n{{body}}', vars);
  const r = await queueMoneyMessage(db, scope, c, { channel: 'email', subject, body: text });
  return { sent: r.status === 'queued', drafted: r.status === 'drafted', reason: r.reason || '' };
}
export async function sendNotice(scope, input = {}) {
  return tx(async (db) => {
    const title = clip(input.title, 160, 'Title', { min: 1 });
    const body = clip(input.body, 600, 'Message');
    if (input.member_id) { const m = await readMember(scope, input.member_id, db); await notify(db, scope, m.id, { title, body }); return { sent_to: 1 }; }
    // Audience: everyone with an active grant of an offer, or every active member of a group.
    let ids = [];
    if (input.offer_id) ids = await db.all("SELECT DISTINCT a.member_id AS id FROM mem_access a JOIN mem_members m ON m.id=a.member_id AND m.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND a.offer_id=? AND a.status='active' AND " + LIVE_GRANT + " AND m.status='active'", [scope.workspaceId, scope.projectId, idOf(input.offer_id, 'Offer')]);
    else if (input.group_id) ids = await db.all("SELECT DISTINCT g.member_id AS id FROM mem_group_members g JOIN mem_members m ON m.id=g.member_id AND m.workspace_id=g.workspace_id WHERE g.workspace_id=? AND g.project_id=? AND g.group_id=? AND g.status='active' AND m.status='active'", [scope.workspaceId, scope.projectId, idOf(input.group_id, 'Group')]);
    else bad('Choose a member, an offer or a group to send the notice to');
    for (const r of ids.slice(0, 2000)) await notify(db, scope, r.id, { title, body });
    return { sent_to: Math.min(ids.length, 2000) };
  });
}

// ---------- S-082 (Batch P): send an invite to any member, and the invited / joined counts ----------
export async function sendInvite(scope, input = {}) {
  if (!config.crm.membersInvite) bad('Member invites are not turned on for this install.', 403);
  return tx(async (db) => {
    const m = await readMember(scope, input.member_id, db);
    if (m.status !== 'active') bad('This member is blocked. Unblock them before inviting them.', 409);
    const st = await settings(scope);
    // The invite IS the welcome email, sent on staff's say-so even when the automatic welcome is off.
    const r = await sendWelcome(db, scope, m, { ...st, welcome_email: 1 });
    if (r.sent || r.drafted) await db.run('UPDATE mem_members SET invited_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [m.id, scope.workspaceId, scope.projectId]);
    return { member_id: m.id, ...r };
  });
}
export async function memberCounts(scope) {
  const r = await one(`SELECT COUNT(*) AS total, COALESCE(SUM(invited_at IS NOT NULL),0) AS invited, COALESCE(SUM(login_count>0),0) AS joined,
      COALESCE(SUM(invited_at IS NOT NULL AND login_count=0),0) AS never_opened FROM mem_members WHERE workspace_id=? AND project_id=? AND status='active'`, [scope.workspaceId, scope.projectId]);
  return { total: Number(r?.total || 0), invited: Number(r?.invited || 0), joined: Number(r?.joined || 0), never_opened: Number(r?.never_opened || 0) };
}

// ---------- GHL-226 (Batch P): a member asks for a fresh sign-in link by email ----------
// The answer is the same whether or not the email belongs to a member, so the page never reveals who is a member.
// A link is minted and queued (through the guarded path) only when the portal login flag is on, the project's
// sign-in method switch allows emailed links (S-091), and an active member has that email.
export async function requestSignInLink(scope, emailRaw) {
  if (!config.crm.membersPortalLogin) return { ok: true };
  const st = await settings(scope);
  if (config.crm.membersPortalW84 && !Number(st.signin_email ?? 1)) return { ok: true };
  const email = emailOf(emailRaw);
  if (!email) return { ok: true };
  return tx(async (db) => {
    const m = await db.get("SELECT * FROM mem_members WHERE workspace_id=? AND project_id=? AND email=? AND status='active' ORDER BY id LIMIT 1", [scope.workspaceId, scope.projectId, email]);
    if (!m) return { ok: true };
    await sendLoginLink(db, scope, memberRow(m), st);
    return { ok: true };
  });
}

// ---------- D-A4-142 (Batch P): the one chat widget the member pages load ----------
export async function portalChatWidget(scope, st) {
  if (!config.crm.membersPortalChat || !st?.chat_widget_id) return null;
  const w = await one('SELECT id, token, name FROM crm_webchat_widgets WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [st.chat_widget_id, scope.workspaceId, scope.projectId]);
  return w ? { id: Number(w.id), token: w.token, name: w.name } : null;
}
export async function listChatWidgets(scope) {
  return q('SELECT id, name, active FROM crm_webchat_widgets WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
}

// ---------- D-A4-143 (Batch P): files shared with the member ----------
// Sharing is a flag on the contact's own file rows. The member sees shared files and their own uploads; staff see the
// same list on the member's page. A share writes a portal notice (and, with S-216's words, the file email follows the
// notice-email rule of D-A4-146 - the notice itself is the record here).
export async function setFileShared(scope, input = {}) {
  if (!config.crm.membersPortalFiles) bad('Portal files are not turned on for this install.', 403);
  return tx(async (db) => {
    const f = await db.get('SELECT * FROM crm_contact_files WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.file_id, 'File'), scope.workspaceId, scope.projectId]);
    if (!f) bad('File not found', 404);
    const shared = flag(input.shared);
    await db.run('UPDATE crm_contact_files SET shared_with_member=?, shared_at=IF(?=1, NOW(3), shared_at) WHERE id=? AND workspace_id=? AND project_id=?', [shared, shared, f.id, scope.workspaceId, scope.projectId]);
    if (shared) {
      const m = await db.get('SELECT id FROM mem_members WHERE contact_id=? AND workspace_id=? AND project_id=?', [f.contact_id, scope.workspaceId, scope.projectId]);
      if (m) await notify(db, scope, m.id, { title: `A file was shared with you: ${f.filename}`, href: '/files', kind: 'file' });
    }
    return { id: Number(f.id), shared: !!shared };
  });
}
export async function contactFiles(scope, contactId) {
  return q('SELECT id, filename, mime, bytes, shared_with_member, member_upload, created_at FROM crm_contact_files WHERE contact_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 200', [contactId, scope.workspaceId, scope.projectId]);
}
export async function memberFiles(scope, member) {
  if (member.contact_id == null) return [];
  const rows = await q(`SELECT id, filename, mime, bytes, member_upload, created_at FROM crm_contact_files
    WHERE contact_id=? AND workspace_id=? AND project_id=? AND (shared_with_member=1 OR member_upload=1) ORDER BY id DESC LIMIT 200`, [member.contact_id, scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), bytes: Number(r.bytes), mine: !!Number(r.member_upload) }));
}
export async function memberFileRow(scope, member, fileId) {
  if (member.contact_id == null) return null;
  return one(`SELECT * FROM crm_contact_files WHERE id=? AND contact_id=? AND workspace_id=? AND project_id=? AND (shared_with_member=1 OR member_upload=1)`,
    [idOf(fileId, 'File'), member.contact_id, scope.workspaceId, scope.projectId]);
}
// A member's upload lands on their contact's files, visible to staff and to the member, and the team is told in-app.
export async function recordMemberUpload(scope, member, { filename, mime, bytes, sha256, storageKey }) {
  if (member.contact_id == null) bad('Your account is not linked to a contact yet. Ask the team.', 409);
  return tx(async (db) => {
    const r = await db.run('INSERT INTO crm_contact_files (workspace_id, project_id, contact_id, filename, mime, bytes, sha256, storage_key, created_by, shared_with_member, member_upload) VALUES (?,?,?,?,?,?,?,?,NULL,1,1)',
      [scope.workspaceId, scope.projectId, member.contact_id, filename, mime, bytes, sha256, storageKey]);
    await activity(db, scope, 'membership.member_uploaded', r.insertId, `${member.display_name}: ${filename}`);
    const mgrs = await staffManagers(scope.workspaceId, db).catch(() => []);
    if (mgrs.length) await staffNotify(scope, mgrs, { kind: 'workflow_notification', title: `${member.display_name} uploaded a file`, body: filename, url: '/crm/memberships?tab=members' }, { db }).catch(() => {});
    return { id: Number(r.insertId) };
  });
}
