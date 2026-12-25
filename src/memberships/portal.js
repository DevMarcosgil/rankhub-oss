// src/memberships/portal.js - what a signed-in member sees (GHL parity wave 2, lane 10). Pure read models plus the one upsell request.
// The member is already resolved from a login link (members.js readLink); everything here takes that member and the link's scope and
// reaches only that member's own grants, progress, credentials and groups. A quiz is sent WITHOUT its answers. Plain text everywhere.
import { q, one } from '../db.js';
import { tx, activity } from '../crm/store.js';
import * as crm from '../crm/store.js';
import { courseProgress, gate, courseGrantedAt, quizOf, attemptsOf, tagsByCourse, listCaptions, listLessonComments, credentialExpired } from './courses.js';
import { groupsFor } from './community.js';
import { paragraphs, bad, clip, availableAt, LIVE_GRANT } from './util.js';
import { appsOf, memberFiles, getPrefs, NOTICE_KINDS, settings as portalSettings } from './members.js';
import { buyLinkFor } from './purchase.js';
import { setAppointmentStatus } from '../crm/calendar.js';
import { config } from '../config.js';

const own = (scope) => [scope.workspaceId, scope.projectId];
const reader = { all: q, get: one };
const day = (d) => new Date(d).toISOString().slice(0, 10);

export async function heldCourses(scope, member) {
  const rows = await q(`SELECT c.id, c.title, c.description, c.cover_url, c.upsell_offer_id, MIN(a.granted_at) AS granted_at
    FROM mem_access a JOIN mem_offer_courses oc ON oc.offer_id=a.offer_id AND oc.workspace_id=a.workspace_id AND oc.project_id=a.project_id
    JOIN mem_courses c ON c.id=oc.course_id AND c.workspace_id=oc.workspace_id AND c.project_id=oc.project_id
    WHERE a.member_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='active' AND ${LIVE_GRANT} AND c.status='published'
    GROUP BY c.id, c.title, c.description, c.cover_url, c.upsell_offer_id ORDER BY MIN(a.granted_at), c.id`, [member.id, ...own(scope)]);
  const tags = await tagsByCourse(scope, rows.map((c) => Number(c.id)));
  const out = [];
  for (const c of rows) {
    const p = await courseProgress(reader, scope, member.id, c.id);
    out.push({ id: Number(c.id), title: c.title, description: c.description, cover_url: c.cover_url, upsell_offer_id: c.upsell_offer_id == null ? null : Number(c.upsell_offer_id), lessons: p.total, done: p.done, pct: p.pct, ...(config.crm.membershipCourseTags ? { tags: tags.get(Number(c.id)) || [] } : {}) });
  }
  return out;
}
// W8.4: the member's upcoming confirmed appointments on their contact (shown only when the portal's appointments switch is on).
export async function appointmentsView(ctx) {
  const { scope, member } = ctx;
  if (member.contact_id == null) return [];
  const rows = await q(`SELECT a.id, a.title, a.start_ms, a.end_ms, k.timezone FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id
    WHERE a.contact_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='confirmed' AND a.start_ms >= ? ORDER BY a.start_ms, a.id LIMIT 50`, [member.contact_id, ...own(scope), Date.now()]);
  const when = (ms, tz) => { try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(Number(ms))); } catch { return new Date(Number(ms)).toISOString(); } };
  return rows.map((r) => ({ id: Number(r.id), title: r.title || 'Appointment', when: when(r.start_ms, r.timezone), ends: when(r.end_ms, r.timezone) }));
}
// W8.4 GHL-730 (CRM_MEMBERS_APPT_CANCEL): the member cancels one of their own upcoming confirmed appointments. Only a row on this member's
// contact, in this workspace and project, is touched. It goes through the team's own cancel (setAppointmentStatus), so the same workflow
// and cancel-notice rules apply as when the team cancels. Booking a new appointment from the portal is not built.
export async function cancelAppointment(ctx, appointmentId) {
  const { scope, member } = ctx;
  if (!config.crm.membersApptCancel) bad('Appointment not found', 404);
  const id = Number(appointmentId);
  if (member.contact_id == null || !Number.isSafeInteger(id) || id <= 0) bad('Appointment not found', 404);
  const a = await one('SELECT id, status, start_ms FROM crm_appointments WHERE id=? AND contact_id=? AND workspace_id=? AND project_id=?', [id, member.contact_id, ...own(scope)]);
  if (!a || a.status !== 'confirmed' || Number(a.start_ms) <= Date.now()) bad('Appointment not found', 404);
  await setAppointmentStatus(scope, { appointment_id: id, status: 'cancelled' });
  return { id, cancelled: true };
}
export async function homeView(ctx) {
  const { scope, member } = ctx;
  const apps = appsOf(ctx.settings || {});
  let courses = apps.courses ? await heldCourses(scope, member) : [];
  // W8.1 D-A4-106 (flag on only): the tag chips over the learner's own courses; a picked tag that is one of them narrows the list. Anything else is ignored.
  let tagChips = null; let tagPicked = '';
  if (config.crm.membershipCourseTags && apps.courses) {
    tagChips = [...new Set(courses.flatMap((c) => c.tags || []))].sort();
    const want = String(ctx.tag || '').trim().toLowerCase();
    tagPicked = tagChips.includes(want) ? want : '';
    if (tagPicked) courses = courses.filter((c) => (c.tags || []).includes(tagPicked));
  }
  const held = new Set((await q(`SELECT offer_id FROM mem_access a WHERE a.member_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='active' AND ${LIVE_GRANT}`, [member.id, ...own(scope)])).map((r) => Number(r.offer_id)));
  const upsellIds = [...new Set(courses.map((c) => c.upsell_offer_id).filter((id) => id && !held.has(id)))];
  const upsells = [];
  for (const id of upsellIds) {
    const o = await one("SELECT o.id, o.title, o.description, o.price_id, o.checkout_token, p.amount_cents FROM mem_offers o LEFT JOIN crm_prices p ON p.id=o.price_id AND p.workspace_id=o.workspace_id WHERE o.id=? AND o.workspace_id=? AND o.project_id=? AND o.status='active'", [id, ...own(scope)]);
    if (o) {
      const u = { id: Number(o.id), title: o.title, description: o.description };
      // GHL-217 (Batch C, flag on only): a locked priced offer carries its Buy link to the checkout page.
      if (config.crm.membershipOfferCheckout && o.price_id) {
        const link = await buyLinkFor(scope, { id: Number(o.id), price_id: o.price_id, checkout_token: o.checkout_token, status: 'active' });
        if (link) { u.buy_url = link.url; u.price_cents = o.amount_cents == null ? null : Number(o.amount_cents); }
      }
      upsells.push(u);
    }
  }
  const notices = await q('SELECT id, title, body, href, read_at, created_at FROM mem_notifications WHERE member_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 15', [member.id, ...own(scope)]);
  const creds = await q('SELECT id, kind, title, code, issued_at, expires_at FROM mem_credentials WHERE member_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL ORDER BY id DESC LIMIT 50', [member.id, ...own(scope)]);
  const groups = apps.communities ? await groupsFor(scope, member) : { mine: [], joinable: [] };
  const appointments = apps.appointments ? await appointmentsView(ctx) : [];
  // The keys apps and appointments reach the page only with the flag on; the page falls back to the pre-W8.4 layout without them.
  return { ...(config.crm.membersPortalW84 ? { apps, appointments } : {}), ...(tagChips ? { tags: tagChips, tag: tagPicked } : {}), courses, upsells, notices: notices.map((n) => ({ ...n, id: Number(n.id), unread: !n.read_at })), unread: notices.filter((n) => !n.read_at).length,
    credentials: apps.courses ? creds.map((c) => ({ ...c, id: Number(c.id), issued: day(c.issued_at), ...(config.crm.membershipCertExpiry ? { expired: credentialExpired(c), expires: c.expires_at ? day(c.expires_at) : null } : {}) })) : [], groups };
}
export async function markNoticesRead(ctx) {
  await q('UPDATE mem_notifications SET read_at=NOW(3) WHERE member_id=? AND workspace_id=? AND project_id=? AND read_at IS NULL', [ctx.member.id, ...own(ctx.scope)]);
}

// A course page: sections (with sub-sections) and lessons with their state for this member.
export async function courseView(ctx, courseId) {
  const { scope, member } = ctx;
  const id = Number(courseId);
  const c = Number.isSafeInteger(id) ? await one("SELECT * FROM mem_courses WHERE id=? AND workspace_id=? AND project_id=? AND status='published'", [id, ...own(scope)]) : null;
  if (!c) bad('Course not found', 404);
  const grantedAt = await courseGrantedAt(reader, scope, member.id, c.id);
  if (!grantedAt) bad('Course not found', 404);
  const cats = await q('SELECT * FROM mem_categories WHERE course_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [c.id, ...own(scope)]);
  const lessons = await q('SELECT id, category_id, title, kind, drip_days, drip_on, thumbnail_url FROM mem_lessons WHERE course_id=? AND workspace_id=? AND project_id=? AND published=1 ORDER BY position, id', [c.id, ...own(scope)]);
  const prog = await courseProgress(reader, scope, member.id, c.id);
  const started = new Set((await q('SELECT lesson_id FROM mem_progress WHERE member_id=? AND course_id=? AND workspace_id=? AND project_id=?', [member.id, c.id, ...own(scope)])).map((r) => Number(r.lesson_id)));
  const catById = new Map(cats.map((k) => [Number(k.id), k]));
  // D-A4-108 (Batch P, flag on only): in-order courses also lock a lesson whose predecessor is unfinished (the gate
  // enforces the same rule; this only paints it). The order is the flat published order, as in courses.gate().
  const inOrder = config.crm.membershipCourseFlow && Number(c.in_order || 0) === 1;
  const prevOf = new Map(lessons.map((l, i) => [Number(l.id), i > 0 ? Number(lessons[i - 1].id) : null]));
  const stateOf = (l) => {
    const k = catById.get(Number(l.category_id)); const p = k?.parent_id ? catById.get(Number(k.parent_id)) : null;
    const when = availableAt([l, k, p].filter(Boolean).map((r) => ({ days: r.drip_days, on: r.drip_on })), grantedAt);
    const done = prog.doneIds.has(Number(l.id));
    const orderLocked = inOrder && prevOf.get(Number(l.id)) != null && !prog.doneIds.has(prevOf.get(Number(l.id)));
    return { id: Number(l.id), title: l.title, kind: l.kind, done, started: started.has(Number(l.id)), locked: when.getTime() > Date.now() || orderLocked, order_locked: orderLocked, opens: day(when), ...(config.crm.membershipLessonAudio ? { thumbnail_url: l.thumbnail_url || null } : {}) };
  };
  const mk = (k) => ({ id: Number(k.id), title: k.title, lessons: lessons.filter((l) => Number(l.category_id) === Number(k.id)).map(stateOf) });
  const tops = cats.filter((k) => k.parent_id == null).map((k) => ({ ...mk(k), children: cats.filter((s) => Number(s.parent_id) === Number(k.id)).map(mk) }));
  const certs = await q("SELECT id, title, code FROM mem_credentials WHERE member_id=? AND course_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL AND kind='certificate' ORDER BY id", [member.id, c.id, ...own(scope)]);
  const first = lessons.map(stateOf).find((l) => !l.done && !l.locked);
  // D-A4-115 (Batch C, flag on only): the player theme and its switches, and the instructor's name when shown.
  const player = config.crm.membershipPlayerThemes ? playerOf(ctx.settings || await portalSettings(scope)) : null;
  let instructor = null;
  if (player?.instructor && c.created_by) { const u = await one('SELECT name FROM users WHERE id=? AND workspace_id=?', [c.created_by, scope.workspaceId]); instructor = u?.name || null; }
  return { course: { id: Number(c.id), title: c.title, description: c.description, cover_url: c.cover_url, ...(instructor ? { instructor } : {}) }, sections: tops, progress: { total: prog.total, done: prog.done, pct: prog.pct },
    certificates: certs.map((x) => ({ id: Number(x.id), title: x.title, code: x.code })), next_lesson: first ? first.id : null, ...(player ? { player } : {}) };
}
// D-A4-115: the player switches as the pages read them (a switch never set reads as on, as stored).
export const playerOf = (st) => (st ? { theme: st.player_theme || null, progress: st.player_progress === undefined ? true : !!Number(st.player_progress), outline: st.player_outline === undefined ? true : !!Number(st.player_outline), instructor: st.player_instructor === undefined ? true : !!Number(st.player_instructor) } : null);

const VIDEO_FILE_RE = /\.(mp4|webm|mov|m4v)(\?|#|$)/i;
export async function lessonView(ctx, lessonId) {
  const { scope, member } = ctx;
  const id = Number(lessonId);
  if (!Number.isSafeInteger(id) || id <= 0) bad('Lesson not found', 404);
  const g = await gate(reader, scope, member, id);
  const done = !!(await one('SELECT 1 AS x FROM mem_progress WHERE member_id=? AND lesson_id=? AND workspace_id=? AND project_id=? AND completed_at IS NOT NULL', [member.id, g.lesson.id, ...own(scope)]));
  const view = { lesson: { id: Number(g.lesson.id), title: g.lesson.title, kind: g.lesson.kind, paragraphs: paragraphs(g.lesson.body), media_url: g.lesson.media_url }, course: { id: Number(g.course.id), title: g.course.title },
    section: g.cat?.title || '', locked: !g.open, order_blocked: !!g.orderBlocked, opens: day(g.availableAt), done };
  if (!g.open) { view.lesson = { id: view.lesson.id, title: view.lesson.title, kind: g.lesson.kind, paragraphs: [], media_url: null }; return view; }
  // GHL-214 (Batch P, flag on only): a page lesson frames the page's public address (the /site/<site>/<page> address).
  if (config.crm.membershipLessonPages && g.lesson.kind === 'page' && g.lesson.site_page_id) {
    const p = await one('SELECT pg.slug AS page_slug, s.slug AS site_slug FROM site_pages pg JOIN site_sites s ON s.id=pg.site_id AND s.workspace_id=pg.workspace_id WHERE pg.id=? AND pg.workspace_id=? AND pg.project_id=?', [g.lesson.site_page_id, ...own(scope)]);
    if (p) view.lesson.page_url = `${config.appUrl}/site/${p.site_slug}/${p.page_slug}`;
  }
  // D-A4-107 (Batch P, flag on only): the lesson's thumbnail.
  if (config.crm.membershipLessonAudio && g.lesson.thumbnail_url) view.lesson.thumbnail_url = g.lesson.thumbnail_url;
  // D-A4-102 (Batch P, flag on only): a direct-file video renders a real <video> with its caption tracks; a hosted
  // embed keeps the frame (its captions are the host's own, as the lesson form notes).
  if (config.crm.membershipLessonCaptions && g.lesson.kind === 'video' && g.lesson.media_url && VIDEO_FILE_RE.test(g.lesson.media_url)) {
    view.lesson.video_file = true;
    view.captions = (await listCaptions(scope, g.lesson.id)).map((c) => ({ id: Number(c.id), language: c.language, label: c.label }));
  }
  if (g.lesson.kind === 'quiz') {
    const z = await quizOf(scope, g.lesson.id);
    if (z) {
      const a = await attemptsOf(reader, scope, z.id, member.id);
      view.quiz = { title: z.title, pass_pct: Number(z.pass_pct), max_attempts: z.max_attempts == null ? null : Number(z.max_attempts), attempts: a.n, passed: a.passed, best: a.best,
        questions: z.questions.map((x) => ({ key: x.key, type: x.type, label: x.label, options: x.options, points: x.points })) }; // no `correct`: the answers never leave the server
    }
  }
  if (g.lesson.kind === 'assignment') {
    const s = await one('SELECT status, feedback, created_at FROM mem_submissions WHERE lesson_id=? AND member_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [g.lesson.id, member.id, ...own(scope)]);
    view.submission = s ? { status: s.status, feedback: s.feedback, sent: day(s.created_at) } : null;
  }
  const order = await q('SELECT id FROM mem_lessons WHERE course_id=? AND workspace_id=? AND project_id=? AND published=1 ORDER BY position, id', [g.course.id, ...own(scope)]);
  const at = order.findIndex((r) => Number(r.id) === Number(g.lesson.id));
  view.next_id = at >= 0 && order[at + 1] ? Number(order[at + 1].id) : null;
  // D-A4-115 (Batch C, flag on only): the player theme rides along for the lesson page.
  if (config.crm.membershipPlayerThemes) view.player = playerOf(ctx.settings || await portalSettings(scope));
  // D-A4-113 (Batch C, flag on only): the lesson's comment thread, under its own mode.
  if (config.crm.membershipLessonComments) { const lc = await listLessonComments(scope, member, g.lesson.id); view.comments = { mode: lc.mode, items: lc.comments }; }
  return view;
}

// GHL-730 (Batch P): the calendar members book on, from the portal settings. The link opens that calendar's public
// booking page with the member's name and email prefilled (the booking page reads name/email from its address).
export async function bookingLink(ctx) {
  const { scope, member } = ctx;
  const calId = ctx.settings?.booking_calendar_id;
  if (!calId) return null;
  const c = await one('SELECT token FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [calId, ...own(scope)]);
  if (!c?.token) return null;
  const qs = new URLSearchParams();
  if (member.display_name) qs.set('name', member.display_name);
  if (member.email) qs.set('email', member.email);
  const s = qs.toString();
  return `${config.appUrl}/b/${c.token}${s ? `?${s}` : ''}`;
}

// ---------- GHL-728 (Batch P): the Account page ----------
export async function accountView(ctx) {
  const { member } = ctx;
  // D-A4-146: the notification choices ride along only with their flag on.
  const prefs = config.crm.membersNotifyPrefs ? await getPrefs(ctx.scope, member.id) : null;
  return { name: member.display_name || '', email: member.email || '', prefs, kinds: NOTICE_KINDS, prefsOn: !!prefs };
}
export async function updateDisplayName(ctx, nameRaw) {
  const { scope, member } = ctx;
  const name = clip(nameRaw, 120, 'Your name', { min: 1 });
  await q('UPDATE mem_members SET display_name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, member.id, ...own(scope)]);
  return { name };
}

// ---------- D-A4-143 (Batch P): the Files page ----------
export async function filesView(ctx) {
  return { files: await memberFiles(ctx.scope, ctx.member) };
}

// ---------- D-A4-144 (Batch P): the Billing page ----------
// The member's contact's documents (estimates, invoices, contracts) with their public links - paying and signing happen
// on those pages, as before - and their subscriptions, with a request-cancel that only notifies the team.
export async function billingView(ctx) {
  const { scope, member } = ctx;
  if (member.contact_id == null) return { documents: [], subscriptions: [] };
  const docs = await q(`SELECT id, kind, number, status, total_cents, public_token FROM crm_documents
    WHERE contact_id=? AND workspace_id=? AND project_id=? AND kind IN ('estimate','invoice','contract') ORDER BY id DESC LIMIT 100`, [member.contact_id, ...own(scope)]);
  const subs = await q(`SELECT id, description, amount_cents, status FROM crm_pay_subscriptions
    WHERE contact_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 50`, [member.contact_id, ...own(scope)]);
  return {
    documents: docs.map((d) => ({ id: Number(d.id), kind: d.kind, number: d.number || '', status: d.status, total_cents: Number(d.total_cents || 0), url: d.public_token ? `${config.appUrl}/d/${d.public_token}` : null })),
    subscriptions: subs.map((s) => ({ id: Number(s.id), description: s.description || '', amount_cents: Number(s.amount_cents || 0), status: s.status })),
  };
}
// A request to cancel: a task for the team on the member's contact and a staff notice. The subscription itself is
// never touched from the portal.
export async function requestCancelSubscription(ctx, subscriptionId) {
  const { scope, member } = ctx;
  if (member.contact_id == null) bad('Subscription not found', 404);
  const id = Number(subscriptionId);
  const s = Number.isSafeInteger(id) ? await one('SELECT id, description FROM crm_pay_subscriptions WHERE id=? AND contact_id=? AND workspace_id=? AND project_id=?', [id, member.contact_id, ...own(scope)]) : null;
  if (!s) bad('Subscription not found', 404);
  return tx(async (db) => {
    const title = `Cancel requested: ${s.description || `subscription ${s.id}`}`.slice(0, 160);
    const open = await db.get('SELECT 1 AS x FROM crm_tasks WHERE contact_id=? AND workspace_id=? AND project_id=? AND title=? AND completed_at IS NULL', [member.contact_id, ...own(scope), title]);
    if (!open) await crm.createTask(db, scope, { contact_id: member.contact_id, title });
    await activity(db, scope, 'membership.cancel_requested', s.id, `${member.display_name}: ${s.description || ''}`);
    return { requested: true, already: !!open };
  });
}

// "I am interested" on an upsell card: a task for the team on the member's contact. Nothing is charged or sent.
export async function requestOffer(ctx, offerId) {
  const { scope, member } = ctx;
  return tx(async (db) => {
    const o = await db.get("SELECT id, title FROM mem_offers WHERE id=? AND workspace_id=? AND project_id=? AND status='active'", [Number(offerId) || 0, ...own(scope)]);
    if (!o) bad('Offer not found', 404);
    // Only an offer one of the member's own courses suggests may be requested.
    const ok = await db.get(`SELECT 1 AS x FROM mem_access a JOIN mem_offer_courses oc ON oc.offer_id=a.offer_id AND oc.workspace_id=a.workspace_id JOIN mem_courses c ON c.id=oc.course_id AND c.workspace_id=oc.workspace_id
      WHERE a.member_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='active' AND ${LIVE_GRANT} AND c.upsell_offer_id=?`, [member.id, ...own(scope), o.id]);
    if (!ok) bad('Offer not found', 404);
    if (member.contact_id == null) bad('Ask the team to enroll you', 409);
    const open = await db.get("SELECT 1 AS x FROM crm_tasks WHERE contact_id=? AND workspace_id=? AND project_id=? AND title=? AND completed_at IS NULL", [member.contact_id, ...own(scope), `Wants: ${o.title}`.slice(0, 160)]);
    if (!open) await crm.createTask(db, scope, { contact_id: member.contact_id, title: `Wants: ${o.title}`.slice(0, 160) });
    await activity(db, scope, 'membership.upsell_requested', o.id, `${member.display_name}: ${o.title}`);
    return { requested: true, already: !!open };
  });
}
