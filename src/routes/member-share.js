// src/routes/member-share.js - the member portal /share/member/<32 hex token> and the public certificate check /share/verify/<code>
// (GHL parity wave 2, lane 10, migrations 284-287). Public like the other portals: the /share/ prefix skips the staff login (src/security.js
// isPublicPath), and the token is the credential. It is the same pattern as the tenant and owner portals (src/routes/pm-share.js):
//   * reads are limited per address (security.consumeRateLimit); writes also per token per minute (api/keys rateCheck), and only for a
//     well-formed token, so a stream of random tokens opens no windows;
//   * an unknown, expired, revoked or blocked link, and a portal switched off, all answer the same 404 page;
//   * every form carries the CSRF field (src/security.js adds it); the page sends no script and a strict content policy;
//   * a member reaches only their own grants, progress, credentials and groups - the read models take the link's scope, never a client id.
// Nothing is sent from here. A result email is a draft in Conversations.
import { consumeRateLimit, wantsJson } from '../security.js';
import { rateCheck } from '../api/keys.js';
import { one } from '../db.js';
import * as members from '../memberships/members.js';
import { config } from '../config.js';
import * as portal from '../memberships/portal.js';
import * as courses from '../memberships/courses.js';
import * as purchase from '../memberships/purchase.js';
import * as community from '../memberships/community.js';
import { certificateText } from '../memberships/courses.js';
import { certificatePdf } from '../memberships/cert-pdf.js';
import { LINK_RE, CODE_RE } from '../memberships/util.js';
import { manifestFor, iconSvg } from '../memberships/pwa.js';
import * as memPush from '../memberships/push.js';
import { stringsFor } from '../memberships/strings.js';
import { putBytes, readLocal, typeOf } from '../field/files.js';
import { safeFetchBuffer } from '../security/ssrf-guard.js';

export const MEMBER_POSTS_PER_MIN = 40;
export const memberRate = (token) => rateCheck({ id: `member:${String(token)}`, rate_per_min: MEMBER_POSTS_PER_MIN });
const CSP = "default-src 'none'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https: data:; frame-src https:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; script-src 'none'; connect-src 'none'; manifest-src 'self'";
const SAVED = {
  completed: 'Marked as done.', quiz: 'Your answers were graded.', assignment: 'Your answer was sent.', joined: 'You joined the group.', left: 'You left the group.', posted: 'Posted.', held: 'Thanks. A moderator will review your post before it shows.',
  commented: 'Comment added.', 'join-requested': 'Thanks. The team will review your request.', reported: 'Thanks. A moderator will take a look.', moderated: 'Done.', requested: 'Thanks. We let the team know you are interested.', read: 'Notices marked as read.',
  cancelled: 'Your appointment was cancelled.',
  // Batch P
  saved: 'Saved.', uploaded: 'Your file was sent to the team.', 'cancel-requested': 'We let the team know. Your subscription stays as it is until they act.',
  login: 'If that email belongs to a member, a sign-in link is on its way. Links last as long as the portal sets.',
  // Batch C
  profile: 'Your profile is saved.', 'lesson-comment': 'Comment posted.',
};
// Batch P: the one script the lesson page loads - it wires the playback-speed picker to the audio player. Static text.
const AUDIO_JS = "document.querySelectorAll('select[data-speed-for]').forEach(function (s) { var a = document.getElementById(s.getAttribute('data-speed-for')); if (!a) return; s.addEventListener('change', function () { a.playbackRate = parseFloat(s.value) || 1; }); });\n";
// Batch P: SSRF-guarded image fetch for certificate layouts (https only, public IPs only, manual redirects, <= 2 MB, 4s timeout).
export async function fetchImage(url, opts = {}) {
  if (!/^https:\/\//i.test(String(url || ''))) return null;
  try {
    const { buffer } = await safeFetchBuffer(url, {
      allowHttp: false,
      timeoutMs: 4000,
      maxBytes: 2 * 1024 * 1024,
      maxRedirects: 3,
      allowedContentTypes: /^image\/(?:png|jpeg)\b/i,
      ...opts,
    });
    return buffer.length ? buffer : null;
  } catch { return null; }
}

export default async function memberSharePages(app) {
  const slow = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Too many requests. Try again in a few minutes.' });
    return true;
  };
  const headers = (reply, csp = CSP) => reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer').header('Content-Security-Policy', csp);
  // Batch P: the base policy sends no script at all. Three opt-in features need a little: member push and the portal
  // chat widget run first-party scripts (script-src 'self'; the widget itself is served from the app origin, which is
  // added), and lesson media (captions / audio) needs media-src. Everything else keeps the strict policy.
  const cspFor = (ctx, { media = false } = {}) => {
    let out = CSP;
    const chatOn = !!(ctx && config.crm.membersPortalChat && ctx.chatWidget);
    const pushOn = !!(ctx && config.crm.membersPush);
    const audioOn = !!(ctx && config.crm.membershipLessonAudio);
    if (chatOn || pushOn || audioOn) {
      let origins = "'self'";
      if (chatOn) { try { origins += ` ${new URL(config.appUrl).origin}`; } catch { /* app url is set in production */ } }
      out = out.replace("script-src 'none'", `script-src ${origins}`).replace("connect-src 'none'", `connect-src ${origins}`);
    }
    if (media) out += "; media-src 'self' https: data:";
    return out;
  };
  const gone = (req, reply) => {
    headers(reply); reply.code(404);
    if (wantsJson(req)) return { error: 'not_found', message: 'This page is not available.' };
    return reply.view('public/member-error.ejs', { title: 'Not available', message: 'This link is not available. Ask the team for a new one.', back: null, brand: null }, { layout: 'layout-member.ejs' });
  };
  // Answers a closed link. In JSON mode gone() returns a body that must be sent here (the caller only gets null), or the request would never finish.
  const sendGone = async (req, reply) => { const r = await gone(req, reply); if (!reply.sent && r && r !== reply) reply.send(r); };
  // Resolves the link. Returns the context, or null after answering (429 / 404).
  async function open(req, reply, { post = false } = {}) {
    if (await slow(req, reply, post ? 'member-post' : 'member', post ? 300 : 900)) return null;
    const token = String(req.params.token || '');
    if (!LINK_RE.test(token)) { await sendGone(req, reply); return null; }
    if (post) {
      const rl = memberRate(token);
      if (!rl.ok) { reply.code(429).header('Retry-After', String(rl.resetSec)).send({ error: 'rate_limited', message: 'Too many changes in a minute. Wait a moment and try again.' }); return null; }
    }
    const ctx = await members.readLink(token);
    if (!ctx) { await sendGone(req, reply); return null; }
    // W8.4: a switched-off area answers like a missing page (courses and lessons, communities, appointments).
    // The courses switch also covers the offer request on a course's upsell card and the certificate PDF (both are course pages).
    const area = (/^\/share\/member\/[^/?]+\/(course|lesson|offer|credential|group|appointments)(?:[/?]|$)/.exec(req.url || '') || [])[1];
    const apps = members.appsOf(ctx.settings);
    if (['course', 'lesson', 'offer', 'credential'].includes(area) && !apps.courses || (area === 'group' && !apps.communities) || (area === 'appointments' && !apps.appointments)) { await sendGone(req, reply); return null; }
    ctx.base = `/share/member/${token}`;
    ctx.actor = { kind: 'member', member: ctx.member };
    // Batch P: the portal wording pack (S-093) and the chosen chat widget (D-A4-142), resolved once per page.
    ctx.strings = stringsFor(config.crm.membersPortalStrings ? ctx.settings.language : 'en');
    ctx.chatWidget = config.crm.membersPortalChat ? await members.portalChatWidget(ctx.scope, ctx.settings) : null;
    return ctx;
  }
  // W8.4: the favicon and language are used only with CRM_MEMBERS_PORTAL_W84 on (see members.js appsOf).
  const brandOf = (ctx) => ({ name: ctx.settings.portal_name || 'Member area', accent: ctx.settings.accent, logo: ctx.settings.logo_url, base: ctx.base,
    favicon: config.crm.membersPortalW84 ? ctx.settings.favicon_url || null : null, lang: config.crm.membersPortalW84 && ctx.settings.language ? ctx.settings.language : 'en' });
  const page = (reply, ctx, view, vm, opts = {}) => {
    headers(reply, cspFor(ctx, opts));
    // Batch P: every page gets the wording pack, the area nav and the chat/push switches, so the layout can draw them.
    const apps = members.appsOf(ctx.settings);
    const S = ctx.strings || stringsFor('en');
    const nav = [{ href: ctx.base, label: S.home }];
    if (apps.appointments) nav.push({ href: `${ctx.base}/appointments`, label: S.appointments });
    if (config.crm.membersPortalFiles) nav.push({ href: `${ctx.base}/files`, label: S.files });
    if (config.crm.membersPortalBilling && apps.billing) nav.push({ href: `${ctx.base}/billing`, label: S.billing });
    if (config.crm.membersPortalAccount) nav.push({ href: `${ctx.base}/account`, label: S.account });
    const chat = ctx.chatWidget ? { src: `${(() => { try { return new URL(config.appUrl).origin; } catch { return ''; } })()}/wc/${ctx.chatWidget.token}/widget.js`, name: ctx.member.display_name || '', email: ctx.member.email || '' } : null;
    return reply.view(`public/${view}.ejs`, { ...vm, brand: brandOf(ctx), base: ctx.base, member: ctx.member, welcome: ctx.settings.welcome_text, S, nav, chat, pushOn: !!config.crm.membersPush }, { layout: 'layout-member.ejs' });
  };
  // A rule from the memberships code (CrmError) becomes a plain page or JSON error; anything else is a real error.
  async function fail(req, reply, ctx, e, back) {
    if (!e.crm) throw e;
    reply.code(e.statusCode);
    if (wantsJson(req)) { headers(reply); return { error: e.message }; }
    return page(reply, ctx, 'member-error', { title: 'Something went wrong', message: e.message, back: back || ctx.base });
  }
  const done = (req, reply, ctx, to, key, out) => {
    headers(reply);
    if (wantsJson(req)) return out ?? { ok: true };
    return reply.redirect(`${to}${to.includes('?') ? '&' : '?'}saved=${encodeURIComponent(key)}`, 303);
  };
  const flash = (req) => SAVED[String(req.query?.saved || '')] || '';

  // ---------- home ----------
  app.get('/share/member/:token', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    await members.touchLogin(ctx);
    const vm = await portal.homeView({ ...ctx, tag: req.query?.tag }); // W8.1 D-A4-106: the learner's tag filter (ignored with the flag off)
    if (wantsJson(req)) { headers(reply); return vm; }
    return page(reply, ctx, 'member-home', { title: 'Home', ...vm, flash: flash(req) });
  });
  app.post('/share/member/:token/notices/read', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    await portal.markNoticesRead(ctx);
    return done(req, reply, ctx, ctx.base, 'read');
  });
  app.post('/share/member/:token/offer/:id/request', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    try { const out = await portal.requestOffer(ctx, req.params.id); return done(req, reply, ctx, ctx.base, 'requested', out); } catch (e) { return fail(req, reply, ctx, e); }
  });

  // ---------- appointments (W8.4, read only) ----------
  app.get('/share/member/:token/appointments', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    const list = await portal.appointmentsView(ctx);
    if (wantsJson(req)) { headers(reply); return { appointments: list }; }
    // GHL-730: the cancel button shows only with CRM_MEMBERS_APPT_CANCEL on; with it off the page is as before.
    // Batch P: the Book button appears when a booking calendar is picked in the portal settings (also GHL-730).
    return page(reply, ctx, 'member-appointments', { title: 'Appointments', appointments: list, cancelOn: config.crm.membersApptCancel, book: await portal.bookingLink(ctx), flash: flash(req) });
  });
  app.post('/share/member/:token/appointments/:id/cancel', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    const to = `${ctx.base}/appointments`;
    if (!config.crm.membersApptCancel) { await sendGone(req, reply); return reply; }
    try { const out = await portal.cancelAppointment(ctx, req.params.id); return done(req, reply, ctx, to, 'cancelled', out); } catch (e) { return fail(req, reply, ctx, e, to); }
  });

  // ---------- courses and lessons ----------
  app.get('/share/member/:token/course/:id', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    try {
      const vm = await portal.courseView(ctx, req.params.id);
      if (wantsJson(req)) { headers(reply); return vm; }
      return page(reply, ctx, 'member-course', { title: vm.course.title, ...vm, flash: flash(req) });
    } catch (e) { return fail(req, reply, ctx, e); }
  });
  app.get('/share/member/:token/lesson/:id', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    try {
      const vm = await portal.lessonView(ctx, req.params.id);
      if (!vm.locked) await courses.openLesson(ctx.scope, ctx.member, vm.lesson.id);
      if (wantsJson(req)) { headers(reply); return vm; }
      return page(reply, ctx, 'member-lesson', { title: vm.lesson.title, ...vm, flash: flash(req) }, { media: true });
    } catch (e) { return fail(req, reply, ctx, e); }
  });
  app.post('/share/member/:token/lesson/:id/complete', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    const to = `${ctx.base}/lesson/${Number(req.params.id) || 0}`;
    // D-A4-108 (Batch P): a course with "move to the next lesson" on sends the member straight to it.
    try { const out = await courses.completeLesson(ctx.scope, ctx.member, Number(req.params.id) || 0); return done(req, reply, ctx, out?.next_lesson_id ? `${ctx.base}/lesson/${out.next_lesson_id}` : to, 'completed', out); } catch (e) { return fail(req, reply, ctx, e, to); }
  });
  // D-A4-102 (Batch P): one caption track of one lesson, as WebVTT. Access is the lesson's own (lessonView decides).
  app.get('/share/member/:token/lesson/:id/caption/:captionId', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membershipLessonCaptions) { await sendGone(req, reply); return reply; }
    try {
      const vm = await portal.lessonView(ctx, req.params.id);
      const listed = (vm.captions || []).find((c) => Number(c.id) === Number(req.params.captionId));
      if (!listed) return gone(req, reply);
      const cap = await courses.captionFor(ctx.scope, Number(req.params.id), listed.id);
      if (!cap) return gone(req, reply);
      headers(reply);
      return reply.type('text/vtt; charset=utf-8').send(cap.vtt);
    } catch (e) { return fail(req, reply, ctx, e); }
  });
  app.post('/share/member/:token/lesson/:id/quiz', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    const to = `${ctx.base}/lesson/${Number(req.params.id) || 0}`;
    // Form fields are named a_<question key>; JSON callers may send { answers: { key: index } }.
    const body = req.body || {}; const answers = {};
    if (body.answers && typeof body.answers === 'object') Object.assign(answers, body.answers);
    for (const [k, v] of Object.entries(body)) if (/^a_[a-z][a-z0-9_]{0,29}$/.test(k)) answers[k.slice(2)] = Array.isArray(v) ? v : [v];
    try { const out = await courses.submitQuiz(ctx.scope, ctx.member, Number(req.params.id) || 0, answers); return done(req, reply, ctx, to, 'quiz', out); } catch (e) { return fail(req, reply, ctx, e, to); }
  });
  app.post('/share/member/:token/lesson/:id/assignment', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    const to = `${ctx.base}/lesson/${Number(req.params.id) || 0}`;
    try { const out = await courses.submitAssignment(ctx.scope, ctx.member, Number(req.params.id) || 0, (req.body || {}).body); return done(req, reply, ctx, to, 'assignment', out); } catch (e) { return fail(req, reply, ctx, e, to); }
  });
  // D-A4-113 (Batch C): comment under a lesson, under the lesson's own mode. Off unless CRM_MEMBERSHIP_LESSON_COMMENTS=1.
  app.post('/share/member/:token/lesson/:id/comment', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    const to = `${ctx.base}/lesson/${Number(req.params.id) || 0}`;
    if (!config.crm.membershipLessonComments) { await sendGone(req, reply); return reply; }
    try { const out = await courses.postLessonComment(ctx.scope, ctx.member, Number(req.params.id) || 0, (req.body || {}).body); return done(req, reply, ctx, to, 'lesson-comment', out); } catch (e) { return fail(req, reply, ctx, e, to); }
  });
  // D-A4-136 (Batch C): the short profile a group with profile_required asks for. Off unless CRM_COMMUNITY_GROUP_OWNER=1.
  app.post('/share/member/:token/profile', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    if (!config.crm.communityGroupOwner) { await sendGone(req, reply); return reply; }
    const back = (req.body || {}).back ? `${ctx.base}/group/${Number((req.body || {}).back) || 0}` : ctx.base;
    try { const out = await members.saveBio(ctx.scope, ctx.member.id, (req.body || {}).bio); return done(req, reply, ctx, back, 'profile', out); } catch (e) { return fail(req, reply, ctx, e, back); }
  });

  // ---------- credentials ----------
  app.get('/share/member/:token/credential/:id/certificate.pdf', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    const id = Number(req.params.id);
    const cred = Number.isSafeInteger(id) ? await one('SELECT * FROM mem_credentials WHERE id=? AND member_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [id, ctx.member.id, ctx.scope.workspaceId, ctx.scope.projectId]) : null;
    if (!cred) return gone(req, reply);
    const text = await certificateText({ get: one }, ctx.scope, cred);
    headers(reply);
    // D-A4-112 / D-A2-108 (Batch P): a design with a layout draws its logo, background and signature image; the
    // images are fetched guarded (https, small, short clock) and a miss simply leaves that part undrawn.
    let images = {};
    if (config.crm.membershipCertLayout && text.layout) {
      const [logo, background, signature] = await Promise.all([fetchImage(text.layout.logo_url), fetchImage(text.layout.background_url), fetchImage(text.signature_url)]);
      images = { logo, background, signature };
    } else if (config.crm.membershipCertLayout && text.signature_url) {
      images = { signature: await fetchImage(text.signature_url) };
    }
    return reply.type('application/pdf').header('Content-Disposition', `attachment; filename="certificate-${cred.code}.pdf"`).header('Content-Security-Policy', "sandbox; default-src 'none'").send(await certificatePdf(text, images));
  });
  // Public check of a certificate code: holder, title, date. No contact details, nothing else about the member.
  app.get('/share/verify/:code', async (req, reply) => {
    if (await slow(req, reply, 'member-verify', 300)) return reply;
    const code = String(req.params.code || '').toUpperCase();
    const cred = CODE_RE.test(code) ? await one(`SELECT cr.kind, cr.title, cr.issued_at, cr.expires_at, cr.revoked_at, m.display_name, s.portal_name FROM mem_credentials cr JOIN mem_members m ON m.id=cr.member_id AND m.workspace_id=cr.workspace_id
      LEFT JOIN mem_settings s ON s.project_id=cr.project_id AND s.workspace_id=cr.workspace_id WHERE cr.code=?`, [code]) : null;
    headers(reply);
    if (!cred || cred.revoked_at) { reply.code(404); return wantsJson(req) ? { valid: false } : reply.view('public/member-error.ejs', { title: 'Not found', message: 'No valid certificate has this code.', back: null, brand: null }, { layout: 'layout-member.ejs' }); }
    const vm = { valid: true, kind: cred.kind, title: cred.title, holder: cred.display_name, issued: new Date(cred.issued_at).toISOString().slice(0, 10), issuer: cred.portal_name || '' };
    // D-A4-109 (Batch C, flag on only): the check page also says when the credential expired, or until when it holds.
    if (config.crm.membershipCertExpiry) { vm.expires = cred.expires_at ? new Date(cred.expires_at).toISOString().slice(0, 10) : null; vm.expired = cred.expires_at ? new Date(cred.expires_at).getTime() <= Date.now() : false; }
    if (wantsJson(req)) return vm;
    return reply.view('public/member-verify.ejs', { title: 'Certificate check', ...vm, brand: { name: vm.issuer || 'Certificate check', accent: '#1f3a5f', logo: null, base: null } }, { layout: 'layout-member.ejs' });
  });

  // ---------- offer checkout (Batch C GHL-217 / D-A4-104 / GHL-218) ----------
  // A public page per priced offer: the 32-hex token in the link is the credential, like the other share pages.
  // Buying places a normal order and hands off to the shared checkout page; the paid order grants the offer.
  // The done page offers the course's one-click upsell when the buyer has a card on file (GHL-218).
  const offerGone = (req, reply) => { reply.code(404); return reply.view('public/member-error.ejs', { title: 'Not found', message: 'This buy link is not available.', back: null, brand: null }, { layout: 'layout-member.ejs' }); };
  app.get('/share/offer/:token', async (req, reply) => {
    if (!config.crm.membershipOfferCheckout) return offerGone(req, reply);
    if (await slow(req, reply, 'offer-checkout', 120)) return reply;
    const data = await purchase.checkoutFor(req.params.token);
    if (!data) return offerGone(req, reply);
    headers(reply);
    return reply.view('public/offer-checkout.ejs', { token: req.params.token, title: data.offer.title, offer: data.offer, price: data.price, courses: data.courses, state: null, error: null, brand: { ...data.brand, base: null } }, { layout: 'layout-member.ejs' });
  });
  app.post('/share/offer/:token/buy', async (req, reply) => {
    if (!config.crm.membershipOfferCheckout) return offerGone(req, reply);
    if (await slow(req, reply, 'offer-checkout', 60)) return reply;
    const b = req.body || {};
    const data = await purchase.checkoutFor(req.params.token);
    if (!data) return offerGone(req, reply);
    try {
      const out = await purchase.buyOffer(req.params.token, { name: b.name, email: b.email, phone: b.phone, coupon_code: b.coupon_code });
      return reply.redirect(out.done_url && out.status === 'paid' ? out.done_url : `/share/checkout/${out.request_key}`);
    } catch (e) {
      headers(reply); reply.code(e.status || 400);
      return reply.view('public/offer-checkout.ejs', { token: req.params.token, title: data.offer.title, offer: data.offer, price: data.price, courses: data.courses, state: null, error: e.message, brand: { ...data.brand, base: null } }, { layout: 'layout-member.ejs' });
    }
  });
  app.get('/share/offer/:token/done', async (req, reply) => {
    if (!config.crm.membershipOfferCheckout) return offerGone(req, reply);
    const st = await purchase.upsellState(req.params.token, req.query.order, req.query.k);
    if (st.state === 'gone') return offerGone(req, reply);
    const data = await purchase.checkoutFor(req.params.token);
    headers(reply);
    return reply.view('public/offer-checkout.ejs', { token: req.params.token, title: 'Thank you', offer: data?.offer || null, price: data?.price || null, courses: data?.courses || [], state: { ...st, order_id: req.query.order || '', request_key: req.query.k || '' }, error: null, brand: data ? { ...data.brand, base: null } : null }, { layout: 'layout-member.ejs' });
  });
  app.post('/share/offer/:token/upsell', async (req, reply) => {
    if (!config.crm.membershipOfferCheckout) return offerGone(req, reply);
    const b = req.body || {};
    const data = await purchase.checkoutFor(req.params.token);
    if (!data) return offerGone(req, reply);
    const back = `/share/offer/${req.params.token}/done?order=${Number(b.order_id) || 0}&k=${encodeURIComponent(String(b.request_key || ''))}`;
    try {
      await purchase.confirmUpsell(req.params.token, { order_id: b.order_id, request_key: b.request_key, upsell_offer_id: b.upsell_offer_id, method_id: b.method_id });
      return reply.redirect(back);
    } catch (e) {
      const st = await purchase.upsellState(req.params.token, b.order_id, b.request_key);
      headers(reply); reply.code(e.status || 400);
      return reply.view('public/offer-checkout.ejs', { token: req.params.token, title: 'Thank you', offer: data.offer, price: data.price, courses: data.courses, state: { ...st, order_id: b.order_id || '', request_key: b.request_key || '' }, error: e.message, brand: { ...data.brand, base: null } }, { layout: 'layout-member.ejs' });
    }
  });

  // ---------- communities ----------
  app.get('/share/member/:token/group/:id', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    try {
      const vm = await community.groupView(ctx.scope, ctx.actor, req.params.id, { channelId: req.query.channel, before: req.query.before });
      if (wantsJson(req)) { headers(reply); return vm; }
      return page(reply, ctx, 'member-group', { title: vm.group.title, ...vm, flash: flash(req), search: community.searchOn(), bio: ctx.member.bio || '' });
    } catch (e) { return fail(req, reply, ctx, e); }
  });
  // W8.2 D-A4-135: search posts and comments the member can already open. Off unless CRM_COMMUNITY_SEARCH=1 (then a missing page).
  app.get('/share/member/:token/search', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!community.searchOn() || !members.appsOf(ctx.settings).communities) { await sendGone(req, reply); return reply; }
    // A search scans text, so it has its own tighter limit per address on top of the general read limit.
    if (await slow(req, reply, 'member-search', 60)) return reply;
    try {
      const vm = await community.searchForMember(ctx.scope, ctx.member, req.query.q);
      if (wantsJson(req)) { headers(reply); return vm; }
      return page(reply, ctx, 'member-search', { title: 'Search', ...vm, flash: '' });
    } catch (e) { return fail(req, reply, ctx, e); }
  });
  const groupPost = (path, key, fn) => app.post(`/share/member/:token/group/:id/${path}`, async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    const gid = Number(req.params.id) || 0; const b = req.body || {};
    const to = `${ctx.base}/group/${gid}${b.channel_id ? `?channel=${Number(b.channel_id) || ''}` : ''}`;
    try { const out = await fn(ctx, gid, b); return done(req, reply, ctx, to, typeof key === 'function' ? key(out) : key, out); } catch (e) { return fail(req, reply, ctx, e, to); }
  });
  groupPost('join', 'joined', (ctx, gid) => community.memberJoin(ctx.scope, ctx.member, gid));
  groupPost('leave', 'left', (ctx, gid) => community.memberLeave(ctx.scope, ctx.member, gid));
  // W8.2 D-A4-103: ask to join a group that takes requests. Answers come as answer_0 .. answer_4 (or an answers array). Back to the home page.
  app.post('/share/member/:token/group/:id/request', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    const gid = Number(req.params.id) || 0; const b = req.body || {};
    const answers = Array.isArray(b.answers) ? b.answers : [0, 1, 2, 3, 4].map((i) => b[`answer_${i}`]);
    try { const out = await community.requestJoin(ctx.scope, ctx.member, gid, answers); return done(req, reply, ctx, ctx.base, 'join-requested', out); } catch (e) { return fail(req, reply, ctx, e, ctx.base); }
  });
  groupPost('post', (out) => (out.status === 'pending' ? 'held' : 'posted'), (ctx, gid, b) => community.createPost(ctx.scope, ctx.actor, { group_id: gid, channel_id: b.channel_id, title: b.title, body: b.body }));
  groupPost('comment', 'commented', (ctx, gid, b) => community.createComment(ctx.scope, ctx.actor, { post_id: b.post_id, parent_id: b.parent_id, body: b.body }));
  groupPost('like', 'moderated', (ctx, gid, b) => community.toggleLike(ctx.scope, ctx.member, { kind: b.kind, id: b.id }));
  groupPost('report', 'reported', (ctx, gid, b) => community.report(ctx.scope, ctx.member, { kind: b.kind, id: b.id, reason: b.reason }));
  groupPost('moderate', 'moderated', (ctx, gid, b) => community.moderate(ctx.scope, ctx.actor, { kind: b.kind, id: b.id, action: b.action, to_channel_id: b.to_channel_id }));
  groupPost('report/dismiss', 'moderated', (ctx, gid, b) => community.dismissReport(ctx.scope, ctx.actor, { report_id: b.report_id }));

  // ---------- Batch P: account, files, billing, push, sign-in page ----------
  // GHL-728 + D-A4-146: the member's account page (name, the email on file, notification choices).
  app.get('/share/member/:token/account', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membersPortalAccount) { await sendGone(req, reply); return reply; }
    const vm = await portal.accountView(ctx);
    if (wantsJson(req)) { headers(reply); return vm; }
    return page(reply, ctx, 'member-account', { title: ctx.strings.account, ...vm, flash: flash(req) });
  });
  app.post('/share/member/:token/account', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    if (!config.crm.membersPortalAccount) { await sendGone(req, reply); return reply; }
    const to = `${ctx.base}/account`; const b = req.body || {};
    try {
      if (b.display_name !== undefined) await portal.updateDisplayName(ctx, b.display_name);
      if (config.crm.membersNotifyPrefs && b.prefs !== undefined) await members.savePrefs(ctx.scope, ctx.member.id, b);
      return done(req, reply, ctx, to, 'saved', { ok: true });
    } catch (e) { return fail(req, reply, ctx, e, to); }
  });
  // D-A4-143: files the team shared with the member, and the member's own uploads back.
  app.get('/share/member/:token/files', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membersPortalFiles) { await sendGone(req, reply); return reply; }
    const vm = await portal.filesView(ctx);
    if (wantsJson(req)) { headers(reply); return vm; }
    return page(reply, ctx, 'member-files', { title: ctx.strings.files, ...vm, flash: flash(req) });
  });
  app.get('/share/member/:token/files/:id/download', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membersPortalFiles) { await sendGone(req, reply); return reply; }
    const row = await members.memberFileRow(ctx.scope, ctx.member, req.params.id);
    if (!row) return gone(req, reply);
    const buf = await readLocal(row.storage_key);
    if (!buf) { reply.code(404); return page(reply, ctx, 'member-error', { title: 'Not available', message: 'That file is not on this server right now. Ask the team to send it again.', back: `${ctx.base}/files` }); }
    headers(reply);
    return reply.type(row.mime || 'application/octet-stream').header('Content-Disposition', `attachment; filename="${String(row.filename || 'file').replace(/["\\]/g, '')}"`).send(buf);
  });
  app.post('/share/member/:token/files/upload', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    if (!config.crm.membersPortalFiles) { await sendGone(req, reply); return reply; }
    const to = `${ctx.base}/files`;
    try {
      const f = (req.body || {}).file;
      if (!f?.upload) { const e = new Error('Choose a file to send.'); e.crm = true; e.statusCode = 400; throw e; }
      const { mime } = typeOf(f.filename, f.mimetype);
      const put = await putBytes(ctx.scope, f.buffer);
      const out = await members.recordMemberUpload(ctx.scope, ctx.member, { filename: f.filename, mime, bytes: put.size_bytes, sha256: put.sha256, storage_key: put.storage_key });
      return done(req, reply, ctx, to, 'uploaded', out);
    } catch (e) { return fail(req, reply, ctx, e, to); }
  });
  // D-A4-144: billing - the member's documents (opened through their own public pages) and subscriptions, where
  // cancelling is a REQUEST to the team, never a self-serve cancel.
  app.get('/share/member/:token/billing', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membersPortalBilling || !members.appsOf(ctx.settings).billing) { await sendGone(req, reply); return reply; }
    const vm = await portal.billingView(ctx);
    if (wantsJson(req)) { headers(reply); return vm; }
    return page(reply, ctx, 'member-billing', { title: ctx.strings.billing, ...vm, flash: flash(req) });
  });
  app.post('/share/member/:token/billing/subscription/:id/cancel', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    if (!config.crm.membersPortalBilling || !members.appsOf(ctx.settings).billing) { await sendGone(req, reply); return reply; }
    const to = `${ctx.base}/billing`;
    try { const out = await portal.requestCancelSubscription(ctx, req.params.id); return done(req, reply, ctx, to, 'cancel-requested', out); } catch (e) { return fail(req, reply, ctx, e, to); }
  });
  // GHL-230: member push - the public key, subscribe / unsubscribe, the service worker and the page script.
  app.get('/share/member/:token/push/key', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membersPush) { await sendGone(req, reply); return reply; }
    headers(reply);
    return { key: await memPush.pushPublicKey() };
  });
  app.post('/share/member/:token/push/subscribe', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    if (!config.crm.membersPush) { await sendGone(req, reply); return reply; }
    try { const out = await memPush.subscribePush(ctx.scope, ctx.member, (req.body || {}).subscription || req.body); return done(req, reply, ctx, ctx.base, 'saved', out); } catch (e) { return fail(req, reply, ctx, e); }
  });
  app.post('/share/member/:token/push/unsubscribe', async (req, reply) => {
    const ctx = await open(req, reply, { post: true }); if (!ctx) return reply;
    if (!config.crm.membersPush) { await sendGone(req, reply); return reply; }
    try { const out = await memPush.unsubscribePush(ctx.scope, ctx.member, req.body || {}); return done(req, reply, ctx, ctx.base, 'saved', out); } catch (e) { return fail(req, reply, ctx, e); }
  });
  app.get('/share/member/:token/sw.js', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membersPush) { await sendGone(req, reply); return reply; }
    headers(reply);
    return reply.type('application/javascript').send(memPush.serviceWorkerJs());
  });
  app.get('/share/member/:token/push.js', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membersPush) { await sendGone(req, reply); return reply; }
    headers(reply);
    return reply.type('application/javascript').send(memPush.pushPageJs(ctx.base));
  });
  app.get('/share/member/:token/audio.js', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    if (!config.crm.membershipLessonAudio) { await sendGone(req, reply); return reply; }
    headers(reply);
    return reply.type('application/javascript').send(AUDIO_JS);
  });
  // GHL-226 + S-088 + S-091: "email me a new sign-in link". The project comes from the portal's own domain when the
  // request arrives on it, else from ?p=<project id> on the link the team shares. The answer is the same whether or
  // not the email belongs to a member, and the send goes through the guarded path (a draft while sending is off).
  const loginBrand = async (scope) => {
    let name = 'Member area'; let logo = null; let image = null; let accent = '#1f3a5f';
    try { const s = await members.settings(scope); name = s.portal_name || name; logo = s.logo_url || null; accent = s.accent || accent; image = config.crm.membersPortalLogin ? s.login_image_url || null : null; } catch { /* defaults */ }
    return { name, logo, image, accent, base: null, lang: 'en', favicon: null };
  };
  const loginScope = async (req) => {
    const host = String(req.headers.host || '').split(':')[0].toLowerCase();
    if (host && config.crm.membersPortalDomain) {
      const d = await one("SELECT workspace_id, project_id FROM site_domains WHERE domain=? AND portal=1 AND status='verified'", [host]);
      if (d) return { workspaceId: Number(d.workspace_id), projectId: Number(d.project_id), userId: null };
    }
    const p = Number((req.query || {}).p || (req.body || {}).p || 0);
    if (p) { const pr = await one('SELECT id, workspace_id FROM projects WHERE id=?', [p]); if (pr) return { workspaceId: Number(pr.workspace_id), projectId: Number(pr.id), userId: null }; }
    return null;
  };
  app.get('/share/member-login', async (req, reply) => {
    if (!config.crm.membersPortalLogin) { reply.code(404); headers(reply); return reply.view('public/member-error.ejs', { title: 'Not available', message: 'This page is not available.', back: null, brand: null }, { layout: 'layout-member.ejs' }); }
    if (await slow(req, reply, 'member-login', 60)) return reply;
    const scope = await loginScope(req);
    if (!scope) { reply.code(404); headers(reply); return reply.view('public/member-error.ejs', { title: 'Not available', message: 'This page is not available.', back: null, brand: null }, { layout: 'layout-member.ejs' }); }
    headers(reply);
    return reply.view('public/member-login.ejs', { title: 'Sign in', brand: await loginBrand(scope), p: scope.projectId, sent: false, S: stringsFor('en') }, { layout: 'layout-member.ejs' });
  });
  app.post('/share/member-login', async (req, reply) => {
    if (!config.crm.membersPortalLogin) { reply.code(404); return { error: 'not_found' }; }
    if (await slow(req, reply, 'member-login', 30)) return reply;
    const scope = await loginScope(req);
    if (!scope) { reply.code(404); return { error: 'not_found' }; }
    await members.requestSignInLink(scope, (req.body || {}).email);
    if (wantsJson(req)) { headers(reply); return { ok: true }; }
    headers(reply);
    return reply.view('public/member-login.ejs', { title: 'Sign in', brand: await loginBrand(scope), p: scope.projectId, sent: true, S: stringsFor('en') }, { layout: 'layout-member.ejs' });
  });

  // ---------- install as an app (white-label web manifest) ----------
  app.get('/share/member/:token/manifest.webmanifest', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    headers(reply);
    return reply.type('application/manifest+json').send(JSON.stringify(manifestFor(ctx.settings, ctx.base)));
  });
  app.get('/share/member/:token/icon.svg', async (req, reply) => {
    const ctx = await open(req, reply); if (!ctx) return reply;
    headers(reply);
    return reply.type('image/svg+xml').send(iconSvg(ctx.settings));
  });
}
