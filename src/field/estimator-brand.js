// src/field/estimator-brand.js - the optional look and extras of an Instant Estimator page (migration 261, Roofr parity R5b).
// Per link, all OFF by default, set by the owner in Field > Instant Estimator:
//   brand color      '#rrggbb', applied through a CSS variable; the button text is white or near-black, whichever reads better, and
//                    a color neither can be read on (contrast under 4.5:1) is refused.
//   team block       names and roles of workspace logins the owner picked (at most 6). Role = the login's Field role name, else its
//                    workspace role. No email, no phone. (RankHub keeps no staff photos, so none are shown.)
//   booking link     the workspace's public booking page (/b/<token>) the owner picked. In the framed embed it is shown as text,
//                    because the sandbox does not let a framed page open a link.
//   reviews block    up to 3 Google reviews that are ALREADY stored in crm_reviews (source google, rating 4 or 5, show_in_widget on;
//                    the reviewer shows as first name and last initial, like the CRM review widget). Nothing is fetched
//                    or written here; with none stored the block is not rendered at all.
//   photo showcase   the photos of a showcase share link the owner picked (same view model as the /s/<token> page and its widget).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail } from '../crm/store.js';
import { viewOfLink } from './share-pages.js';

export const MAX_TEAM = 6;
export const MAX_REVIEWS = 3;
export const MAX_SHOWCASE_PHOTOS = 6;
const HEX = /^#[0-9a-f]{6}$/;
const on = (v) => v === true || v === 1 || v === '1' || v === 'on' || v === 'true';
const jsonOf = (v) => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

// ---------- color ----------
// '#abc' or '#AABBCC' -> '#aabbcc'; anything else -> null.
export function normHex(v) {
  let s = String(v ?? '').trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(s)) s = `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  return HEX.test(s) ? s : null;
}
const lin = (c) => { const x = c / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
export function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}
export function contrast(a, b) {
  const la = luminance(a); const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
const LIGHT_TEXT = '#ffffff'; const DARK_TEXT = '#111111';
// { color, text, ratio } for a color that can carry readable button text, else null.
export function readableOn(hex) {
  const h = normHex(hex);
  if (!h) return null;
  const light = contrast(h, LIGHT_TEXT); const dark = contrast(h, DARK_TEXT);
  const text = light >= dark ? LIGHT_TEXT : DARK_TEXT; const ratio = Math.max(light, dark);
  return ratio >= 4.5 ? { color: h, text, ratio: Math.round(ratio * 100) / 100 } : null;
}
// The owner's input: blank = no brand color; a bad or unreadable color is a 400 that says why.
export function checkBrandColor(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const h = normHex(raw);
  if (!h) fail(400, 'Brand color: type a hex color such as #0f6b5c.');
  if (!readableOn(h)) fail(400, 'Brand color: button text would be hard to read on that color. Pick a darker or a lighter shade.');
  return h;
}

// ---------- owner side ----------
// The things the owner may pick from (this workspace and project only), for the settings page.
export async function pickersFor(scope) {
  const [users, calendars, showcases, reviews] = await Promise.all([
    q('SELECT u.id, u.name, u.role, (SELECT r.name FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id WHERE ur.workspace_id=u.workspace_id AND ur.user_id=u.id LIMIT 1) AS field_role FROM users u WHERE u.workspace_id=? AND u.deactivated_at IS NULL AND u.name IS NOT NULL AND u.name <> \'\' ORDER BY u.name LIMIT 100', [scope.workspaceId]),
    q('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY id LIMIT 50', [scope.workspaceId, scope.projectId]),
    q("SELECT id, title FROM field_share_links WHERE workspace_id=? AND project_id=? AND kind='showcase' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY id DESC LIMIT 50", [scope.workspaceId, scope.projectId]),
    one("SELECT COUNT(*) AS n FROM crm_reviews WHERE workspace_id=? AND project_id=? AND source='google' AND show_in_widget=1 AND rating >= 4", [scope.workspaceId, scope.projectId]),
  ]);
  return {
    users: users.map((u) => ({ id: Number(u.id), name: u.name, role: roleLabel(u.field_role, u.role) })),
    calendars: calendars.map((c) => ({ id: Number(c.id), name: c.name })),
    showcases: showcases.map((s) => ({ id: Number(s.id), title: s.title || `Showcase ${s.id}` })),
    reviews: Number(reviews?.n || 0),
  };
}
const WORKSPACE_ROLE = { owner: 'Owner', admin: 'Manager', member: 'Team member', viewer: 'Team member' };
// First name and last initial, as the CRM review widget does.
export const shortName = (n) => { const p = String(n).trim().split(/\s+/); return (p.length > 1 ? `${p[0]} ${p[p.length - 1][0]}.` : p[0]).slice(0, 60); };
export const roleLabel = (fieldRole, role) => String(fieldRole || WORKSPACE_ROLE[role] || 'Team member').slice(0, 60);

// Validates and saves one link's options. Form fields: brand_color, show_team + team_<userId>, show_booking + booking_calendar_id,
// show_reviews, show_showcase + showcase_link_id. Everything the owner picks must belong to this workspace (and project).
export async function saveBrand(scope, input) {
  const row = await one('SELECT id FROM field_estimators WHERE id=? AND workspace_id=? AND project_id=?', [Number(input.id) || 0, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Estimator link not found');
  const color = checkBrandColor(input.brand_color);
  const showTeam = on(input.show_team); const showBooking = on(input.show_booking); const showReviews = on(input.show_reviews); const showShowcase = on(input.show_showcase);

  const wanted = Object.keys(input).filter((k) => /^team_\d+$/.test(k) && on(input[k])).map((k) => Number(k.slice(5)));
  if (wanted.length > MAX_TEAM) fail(400, `Team block: pick at most ${MAX_TEAM} people.`);
  let teamIds = [];
  if (wanted.length) {
    const ok = await q(`SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND id IN (${wanted.map(() => '?').join(',')})`, [scope.workspaceId, ...wanted]);
    if (ok.length !== wanted.length) fail(400, 'Team block: one of the people is not on your team.');
    teamIds = wanted;
  }
  if (showTeam && !teamIds.length) fail(400, 'Team block: pick at least one person, or turn the block off.');

  let calendarId = null;
  if (showBooking) {
    calendarId = Number(input.booking_calendar_id) || 0;
    const c = calendarId ? await one('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [calendarId, scope.workspaceId, scope.projectId]) : null;
    if (!c) fail(400, 'Booking link: pick one of your active booking calendars, or turn it off.');
  }
  let showcaseId = null;
  if (showShowcase) {
    showcaseId = Number(input.showcase_link_id) || 0;
    const s = showcaseId ? await one("SELECT id FROM field_share_links WHERE id=? AND workspace_id=? AND project_id=? AND kind='showcase' AND revoked_at IS NULL", [showcaseId, scope.workspaceId, scope.projectId]) : null;
    if (!s) fail(400, 'Photo showcase: pick one of your showcase links, or turn it off.');
  }
  await q('UPDATE field_estimators SET brand_color=?, show_team=?, team_user_ids=?, show_booking=?, booking_calendar_id=?, show_reviews=?, show_showcase=?, showcase_link_id=? WHERE id=? AND workspace_id=? AND project_id=?',
    [color, showTeam ? 1 : 0, JSON.stringify(teamIds), showBooking ? 1 : 0, calendarId, showReviews ? 1 : 0, showShowcase ? 1 : 0, showcaseId, row.id, scope.workspaceId, scope.projectId]);
  return { id: Number(row.id), brand_color: color };
}

// What the owner's form shows for one link.
export function optionsOf(row) {
  return {
    brand_color: normHex(row.brand_color) || '', show_team: !!row.show_team, team_user_ids: (jsonOf(row.team_user_ids) || []).map(Number),
    show_booking: !!row.show_booking, booking_calendar_id: row.booking_calendar_id == null ? null : Number(row.booking_calendar_id),
    show_reviews: !!row.show_reviews, show_showcase: !!row.show_showcase, showcase_link_id: row.showcase_link_id == null ? null : Number(row.showcase_link_id),
  };
}

// ---------- public side ----------
// The blocks one public page shows. `est` is the link's row (estimatorByToken). Each block is null when it is off or has nothing to
// show; reviews and showcase photos come only from records already in this workspace and project. Never throws for a missing record.
export async function blocksFor(est, { embed = false } = {}) {
  const o = est.brand || {};
  const out = { style: '', team: null, booking: null, reviews: null, showcase: null };
  const ready = readableOn(o.brand_color);
  if (ready) out.style = `--est-brand:${ready.color};--est-brand-text:${ready.text}`;
  const scope = { workspaceId: est.workspace_id, projectId: est.project_id };

  if (o.show_team && o.team_user_ids?.length) {
    const ids = o.team_user_ids.map(Number).filter(Boolean).slice(0, MAX_TEAM);
    if (ids.length) {
      const rows = await q(`SELECT u.id, u.name, u.role, (SELECT r.name FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id WHERE ur.workspace_id=u.workspace_id AND ur.user_id=u.id LIMIT 1) AS field_role FROM users u WHERE u.workspace_id=? AND u.deactivated_at IS NULL AND u.name IS NOT NULL AND u.name <> '' AND u.id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]);
      const by = new Map(rows.map((r) => [Number(r.id), r]));
      const prof = new Map((await q('SELECT user_id, job_title, bio, photo_url FROM user_profiles WHERE workspace_id=? AND user_id IN (?)', [scope.workspaceId, ids]).catch(() => [])).map((r) => [Number(r.user_id), r])); // lane I: own profile (title, bio, photo)
      const people = ids.map((id) => by.get(id)).filter(Boolean).map((r) => { const pr = prof.get(Number(r.id)) || {}; return { name: String(r.name).slice(0, 80), role: pr.job_title ? String(pr.job_title).slice(0, 80) : roleLabel(r.field_role, r.role), ...(pr.bio ? { bio: String(pr.bio).slice(0, 500) } : {}), ...(pr.photo_url && /^https:\/\//.test(pr.photo_url) ? { photo_url: String(pr.photo_url) } : {}) }; });
      if (people.length) out.team = people;
    }
  }
  if (o.show_booking && o.booking_calendar_id) {
    const c = await one('SELECT name, token FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [o.booking_calendar_id, scope.workspaceId, scope.projectId]);
    if (c && /^[a-f0-9]{32}$/.test(String(c.token))) out.booking = { name: String(c.name).slice(0, 120), path: `/b/${c.token}`, url: `${config.appUrl}/b/${c.token}`, embed };
  }
  if (o.show_reviews) {
    const rows = await q("SELECT author, rating, body, reviewed_at FROM crm_reviews WHERE workspace_id=? AND project_id=? AND source='google' AND show_in_widget=1 AND rating >= 4 AND body <> '' ORDER BY reviewed_at DESC, id DESC LIMIT ?", [scope.workspaceId, scope.projectId, MAX_REVIEWS]);
    if (rows.length) out.reviews = rows.map((r) => ({ author: shortName(r.author), rating: Math.min(5, Math.max(1, Number(r.rating))), body: String(r.body).slice(0, 300) }));
  }
  if (o.show_showcase && o.showcase_link_id) {
    const link = await one("SELECT * FROM field_share_links WHERE id=? AND workspace_id=? AND project_id=? AND kind='showcase' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())", [o.showcase_link_id, scope.workspaceId, scope.projectId]);
    if (link && link.token) {
      const view = await viewOfLink({ ...link, photo_ids: jsonOf(link.photo_ids) });
      const photos = view.photos.filter((p) => p.kind === 'photo').slice(0, MAX_SHOWCASE_PHOTOS).map((p) => ({ src: p.thumb_url, caption: String(p.caption || '').slice(0, 140) }));
      if (photos.length) out.showcase = { title: view.title, photos };
    }
  }
  return out;
}
