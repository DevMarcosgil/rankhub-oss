// Webinars (GHL parity wave 2, lane 11: live and on-demand, recurring and evergreen schedules, webinar funnels, watch analytics).
// A webinar is public only when it is active AND its site is published; only an owner or admin may activate one. Registering
// makes (or matches) a contact and a registration with a random watch token that is stored hashed and travels in the watch
// page's address; it is a capability for that one registration, not a person's data. Reminder emails are drafts in the normal
// outbound-email gate: nothing is sent from here.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, idOf, activity, createContact } from '../crm/store.js';
import { hashToken, newHexToken } from '../util/token-hash.js';
import { ownedSite } from './store.js';
import * as R from './rules.js';
import { cleanWebinar, upcoming, isValidSession, stateOf, dropOff } from './webinar-rules.js';
import { recordEvent, visitorHash, deviceOf } from './analytics.js';

const parse = (s) => { try { return JSON.parse(s); } catch { return {}; } };
const out = (w) => ({ ...w, schedule: parse(w.schedule) });

export async function listWebinars(scope) {
  const rows = await q(`SELECT w.*, (SELECT COUNT(*) FROM site_webinar_registrations r WHERE r.webinar_id=w.id AND r.workspace_id=w.workspace_id AND r.project_id=w.project_id) AS registrations
    FROM site_webinars w WHERE w.workspace_id=? AND w.project_id=? AND w.archived_at IS NULL ORDER BY w.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
  return rows.map(out);
}
export async function getWebinar(scope, id) {
  const w = await one('SELECT * FROM site_webinars WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(id, 'Webinar'), scope.workspaceId, scope.projectId]);
  if (!w) fail(404, 'Webinar not found');
  return out(w);
}
export async function saveWebinar(scope, input) {
  const c = cleanWebinar(input);
  if (c.status === 'active' && !scope.admin) fail(403, 'Only an owner or admin can make a webinar public');
  return tx(async (db) => {
    let siteId = null;
    if (input.site_id) { const s = await ownedSite(scope, input.site_id, db); siteId = s.id; }
    if (input.webinar_id) {
      const old = await db.get('SELECT status FROM site_webinars WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.webinar_id, 'Webinar'), scope.workspaceId, scope.projectId]);
      if (!old) fail(404, 'Webinar not found');
      if (old.status === 'active' && !scope.admin) fail(403, 'Only an owner or admin can change a public webinar');
      await db.run('UPDATE site_webinars SET site_id=?, title=?, kind=?, description=?, video_url=?, replay_url=?, duration_min=?, schedule=?, status=? WHERE id=? AND workspace_id=? AND project_id=?', [siteId, c.title, c.kind, c.description, c.video_url, c.replay_url, c.duration_min, JSON.stringify(c.schedule), c.status, Number(input.webinar_id), scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'site.webinar_saved', Number(input.webinar_id), `${c.title} (${c.status})`);
      return { id: Number(input.webinar_id) };
    }
    const r = await db.run('INSERT INTO site_webinars (workspace_id, project_id, site_id, title, kind, description, video_url, replay_url, duration_min, schedule, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, siteId, c.title, c.kind, c.description, c.video_url, c.replay_url, c.duration_min, JSON.stringify(c.schedule), c.status]);
    await activity(db, scope, 'site.webinar_created', r.insertId, `${c.title} (${c.status})`);
    return { id: r.insertId };
  });
}
export async function archiveWebinar(scope, input) {
  if (!scope.admin) fail(403, 'Only an owner or admin can remove a webinar');
  const r = await q('UPDATE site_webinars SET archived_at=CURRENT_TIMESTAMP(3), status=\'draft\' WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.webinar_id, 'Webinar'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Webinar not found');
  return { archived: true };
}

// Registrations, attendance and where people stopped watching.
export async function webinarStats(scope, id) {
  const w = await getWebinar(scope, id);
  const rows = await q(`SELECT r.id, r.session_at, c.name, c.email, COALESCE(v.seconds, 0) AS seconds FROM site_webinar_registrations r
    JOIN crm_contacts c ON c.id=r.contact_id AND c.workspace_id=r.workspace_id LEFT JOIN site_webinar_watch v ON v.registration_id=r.id AND v.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.webinar_id=? ORDER BY r.id DESC LIMIT 500`, [scope.workspaceId, scope.projectId, w.id]);
  return { webinar: w, ...dropOff(rows.map((r) => Number(r.seconds)), w.duration_min), people: rows.map((r) => ({ name: r.name, email: r.email, session_at: r.session_at, seconds: Number(r.seconds) })) };
}

// ---------- public ----------
export async function liveWebinar(site, id) {
  const w = await one("SELECT * FROM site_webinars WHERE id=? AND workspace_id=? AND project_id=? AND status='active' AND archived_at IS NULL", [Number(id) || 0, site.workspace_id, site.project_id]);
  return w ? out(w) : null;
}
// What a page element needs: the next sessions, and (with a valid watch token) this person's state and the video.
export async function webinarCtx(site, ids, regToken) {
  const map = new Map();
  const now = Date.now();
  for (const id of [...new Set(ids.map(Number).filter(Boolean))]) {
    const w = await liveWebinar(site, id);
    if (!w) continue;
    const entry = { id: w.id, title: w.title, kind: w.kind, upcoming: upcoming(w, now, 8), video_url: '', state: 'none', starts_at: null, replay: false };
    if (regToken) {
      const reg = await one('SELECT id, session_at FROM site_webinar_registrations WHERE webinar_id=? AND token_hash=? AND workspace_id=? AND project_id=?', [w.id, hashToken(regToken), site.workspace_id, site.project_id]);
      if (reg) {
        const at = new Date(reg.session_at).getTime(); const st = stateOf(w, at, now);
        entry.state = st; entry.starts_at = new Date(at).toISOString();
        if (st === 'live') entry.video_url = w.video_url;
        if (st === 'ended' && w.replay_url) { entry.video_url = w.replay_url; entry.replay = true; }
      }
    }
    map.set(String(w.id), entry);
  }
  return map;
}
export async function register(site, input, { ip = '', ua = '' } = {}) {
  if (input.website) return { ok: true, honeypot: true };
  const w = await liveWebinar(site, input.webinar_id);
  if (!w) fail(404, 'This webinar is not open for sign-up');
  const name = R.text(input.name, { max: 160, min: 1, label: 'Name' });
  const email = R.text(input.email, { max: 254, min: 1, label: 'Email' }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email');
  const at = Date.parse(String(input.session || ''));
  const now = Date.now();
  const ms = Number.isNaN(at) ? upcoming(w, now, 1)[0]?.ms : at;
  if (!ms || !isValidSession(w, ms, now)) fail(400, w.kind === 'live' && !upcoming(w, now, 1).length ? 'No time is scheduled for this webinar yet' : 'Pick one of the listed times');
  const sc = { workspaceId: site.workspace_id, projectId: site.project_id, userId: null };
  const token = newHexToken();
  const res = await tx(async (db) => {
    let c = await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND email=? AND workspace_id=? AND deleted_at IS NULL', [site.project_id, email, site.workspace_id]);
    if (!c) c = await createContact(db, sc, { name, email, source: 'webinar' });
    await db.run("INSERT INTO site_webinar_registrations (workspace_id, project_id, webinar_id, contact_id, session_at, token_hash) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE token_hash=VALUES(token_hash)", [site.workspace_id, site.project_id, w.id, c.id, new Date(ms), hashToken(token)]);
    await activity(db, sc, 'site.webinar_registered', w.id, w.title);
    return { contact_id: c.id };
  });
  recordEvent(site, { pageId: Number(input.page_id) || null, kind: 'lead', visitor: visitorHash(ip, ua), device: deviceOf(ua) }).catch(() => {});
  return { ok: true, token, session_at: new Date(ms).toISOString(), contact_id: res.contact_id };
}
// The player sends seconds watched about every 15 seconds. Only the furthest value is kept; it can never exceed the length plus a margin.
export async function watchBeacon(site, body) {
  const t = String(body?.t || ''); const secs = Number(body?.s);
  if (!/^[a-f0-9]{32}$/.test(t) || !Number.isInteger(secs) || secs < 0) return false;
  const w = await liveWebinar(site, body?.w);
  if (!w) return false;
  const reg = await one('SELECT id FROM site_webinar_registrations WHERE webinar_id=? AND token_hash=? AND workspace_id=? AND project_id=?', [w.id, hashToken(t), site.workspace_id, site.project_id]);
  if (!reg) return false;
  const capped = Math.min(secs, Number(w.duration_min) * 60 + 300);
  await q('INSERT INTO site_webinar_watch (workspace_id, project_id, webinar_id, registration_id, seconds) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE seconds=GREATEST(seconds, VALUES(seconds)), updated_at=CURRENT_TIMESTAMP(3)', [site.workspace_id, site.project_id, w.id, reg.id, capped]);
  return true;
}
void crypto;
