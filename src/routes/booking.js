// Public booking pages (GHL lane batch B2): /b/<token> shows real open slots and books; /b/<token>/manage/<id>?t=<cap>
// lets the visitor cancel or reschedule. The business behind a token is resolved on the server only. Rate limited per
// IP. The receipt page shows the manage link; the calendar's own confirmation and reminders go out only when its owner switched them on
// (src/crm/calendar-notify.js, through the usual consent and sending gates).
//
// W3.1 (migration 359): the same page is also served at the readable address /book/<workspace key>/<slug>, and /book/<key>?c=a,b lists several
// calendars. A page may be framed only by itself, or, with ?embed=1, by the websites its owner listed (Content-Security-Policy frame-ancestors; never
// a wildcard). /b/<token>/embed.js builds the sandboxed iframe. Every value printed on the page is escaped; the description is rendered by a small
// escaped-first formatter (calendar-w31-rules.js richText).
import crypto from 'node:crypto';
import * as cal from '../crm/calendar.js';
import * as W31 from '../crm/calendar-w31-rules.js';
import * as w32 from '../crm/calendar-w32.js'; // W3.2 F-057: calendar groups
import { publicMenu } from '../crm/calendar-services.js'; // wave 2 lane 18: services menu, events
import * as otl from '../crm/booking-links.js'; // wave 2 lane 9: single-use links from the workflow action
import { offer as bookingPayOffer, checkCoupon } from '../crm/booking-pay.js'; // wave 2 lane 17: deposit or full payment at booking (off unless a rule and online payment are on)
import { formFields } from '../crm/store.js';
import { captureBookingLead } from '../leads/store.js';
import { classifySource, classifyTown } from '../leads/tracking.js';
import { linkBookingToFieldJob, saveBookingLinkRule } from '../field/booking-link.js';
import { ownedProject } from '../connections.js';
import { consumeRateLimit, wantsJson, can } from '../security.js';
import { one } from '../db.js';
import { config } from '../config.js';

const todayIn = (tz) => cal.localDate(Date.now(), tz);
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const originsOf = (c) => { try { return W31.parseOrigins(c?.embed_origins ?? ''); } catch { return []; } };
const truthy = (v) => ['1', 'true', 'on', 'yes', true].includes(Array.isArray(v) ? v[v.length - 1] : v);

export default async function bookingRoutes(app) {
  app.post('/crm/calendars/field-link', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'Sign in required' });
    if (!can(req.auth, 'admin')) return reply.code(403).send({ error: 'Only an owner or admin can change booking rules.' });
    if (!req.apps.has('field') || !req.apps.has('crm')) return reply.code(403).send({ error: 'Field and CRM access required.' });
    const projectId = Number(req.query.project || req.cookies?.rh_project);
    if (!Number.isSafeInteger(projectId) || projectId <= 0) return reply.code(400).send({ error: 'Choose a project.' });
    const project = await ownedProject(req.auth.workspace.id, projectId);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const rule = await saveBookingLinkRule({ workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id },
      { ...req.body, auto_create_visit: truthy(req.body?.auto_create_visit) });
    if (wantsJson(req)) return rule;
    return reply.redirect('/crm/calendar-setup?project=' + project.id + '&tab=field-link&calendar=' + rule.calendar_id + '&saved=1', 303);
  });

  // The framing rule goes on every booking response: nobody may frame a page its owner did not open to them.
  const guardFrame = (reply, origins, embed, customCode = false) => {
    const open = !!(embed && origins.length);
    reply.header('Content-Security-Policy', customCode ? W31.BOOKING_CSP_WITH_CODE(origins, open) : W31.BOOKING_CSP(origins, open)); // Batch R2 D-A2-048: the owner's own page code relaxes this calendar's page only
    if (!open) reply.header('X-Frame-Options', 'SAMEORIGIN');
    reply.header('Referrer-Policy', 'same-origin');
  };
  // Batch R2 D-A2-048: the calendar's own tracking/custom code, only while CRM_BOOKING_PAGE_CODE is on and only on the booking page itself.
  const hasPageCode = (c) => !!config.crm?.bookingPageCode && !!(c?.page_head_code || c?.page_body_code);
  const view = async (reply, data) => {
    const c = data.calendar;
    // Batch R2 D-A1-101: the public page speaks the workspace's language (page-body strings only while CRM_I18N_PAGE_BODIES is on).
    let tr = (s) => s;
    if (config.crm?.i18nPageBodies && c?.workspace_id) {
      const w = await one('SELECT language FROM workspaces WHERE id=?', [c.workspace_id]).catch(() => null);
      const { translator, languageFor } = await import('../i18n.js');
      tr = translator(languageFor(null, w?.language));
    }
    return reply.view('public/booking.ejs', {
      tr,
      title: c?.name || 'Booking unavailable', error: null, receipt: null, appointment: null, manage: null, values: {}, menu: null, want: {}, slots: null, list: null,
      base: c ? `/b/${c.token}` : '/', embed: false, noticesOn: false, changeClosed: null, accentStyle: c ? W31.colorStyle(c.widget_color) : '', richDesc: c ? W31.richText(c.description) : '',
      pageHeadCode: hasPageCode(c) && !data.manage ? c.page_head_code : '', pageBodyCode: hasPageCode(c) && !data.manage ? c.page_body_code : '',
      payOn: false, tz: '', zones: [], durations: [], pickDuration: 0, locations: [], bkForm: null, link: () => '', prev: null, next: null, requestKey: '', customerDoc: !!data.embed, ...data,
    }, { layout: 'layout-public.ejs' });
  };
  // want: the service, add-ons and person the visitor picked (wave 2 lane 18). A bad choice shows its message instead of crashing.
  async function slotsFor(c, date, exceptId = 0, want = {}) {
    let d = date; const tz = c.timezone;
    try { cal.validDate(d); } catch { d = todayIn(tz); }
    try { return await cal.availability(c, d, exceptId, want); }
    catch (e) { if (!e.crm) throw e; return { date: d, timezone: tz, items: [], error: e.message }; }
  }
  const wantFrom = (src = {}) => ({ service_id: src.service ?? src.service_id, addon_ids: src.addons ?? src.addon_ids, staff_user_id: src.staff ?? src.staff_user_id, duration_minutes: src.duration ?? src.duration_minutes });
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    return true;
  };
  // What a visitor may see of the open times: "look busy" hides a steady share, "seats left" can be switched off, and the labels follow the
  // visitor's own zone when the calendar lets them pick one. Booking itself still checks every rule on the real list.
  function present(c, slots, tz) {
    if (!slots || !Array.isArray(slots.items)) return slots;
    let items = slots.items;
    if (c.calendar_type !== 'event' && Number(c.look_busy_pct) > 0) items = W31.lookBusy(items, c.look_busy_pct, `${c.id}`);
    if (tz && tz !== c.timezone) items = items.map((s) => ({ ...s, label: W31.labelIn(s.start_at, tz) }));
    if (!Number(c.show_seats)) items = items.map(({ seats_left, ...rest }) => rest);
    return { ...slots, items };
  }
  const zoneOf = (c, v) => (Number(c.show_tz_picker) && typeof v === 'string' && W31.validZone(v) ? v : '');
  const zoneList = (c, tz) => [...new Set([c.timezone, tz, ...W31.COMMON_ZONES].filter(Boolean))];
  // The attached form, as a visitor sees it (no hidden fields).
  async function attached(c) {
    if (!c.form_id) return null;
    const f = await one('SELECT id, title, fields FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [c.form_id, c.workspace_id, c.project_id]);
    if (!f) return null;
    return { id: Number(f.id), title: f.title, fields: formFields(f).filter((x) => x.type !== 'hidden').map((x) => ({ key: x.key, label: x.label, type: x.type, required: !!x.required, options: Array.isArray(x.options) ? x.options : [] })) };
  }
  const placesOf = (c) => W31.parseLocationsJson(c.meeting_locations).map((l) => ({ id: l.id, type: l.type, label: l.label, show: l.type === 'in_person' || l.type === 'phone' ? l.value : '' })); // a video link is shown only on the receipt
  // W3.3 D-A2-027: the coupon box shows only when this calendar charges something.
  const payOnFor = async (c) => !!(await one("SELECT 1 AS x FROM crm_booking_pay_rules WHERE workspace_id=? AND project_id=? AND calendar_id=? AND mode<>'off'", [c.workspace_id, c.project_id, c.id]));
  const hasNotices = async (c) => !!(await one("SELECT 1 AS x FROM crm_calendar_notifications WHERE workspace_id=? AND calendar_id=? AND enabled=1 AND kind='confirmation' AND channel IN ('email','sms','whatsapp') LIMIT 1", [c.workspace_id, c.id]));
  const linkOf = (base, params) => (date) => `${base}?${new URLSearchParams(Object.fromEntries(Object.entries({ ...params, date }).filter(([, v]) => v !== '' && v != null && v !== 0 && v !== false))).toString()}`;

  async function showPage(req, reply, c, { base, embed, extra = {}, status = 200 }) {
    const origins = originsOf(c);
    guardFrame(reply, origins, embed, hasPageCode(c));
    const want = wantFrom(req.query);
    const tz = zoneOf(c, req.query.tz);
    const slots = present(c, await slotsFor(c, String(req.query.date || ''), 0, want), tz);
    const menu = await publicMenu(c);
    const sc = cal.safeCalendar(c);
    const durations = W31.allowedDurations(c);
    const pick = durations.includes(Number(req.query.duration)) ? Number(req.query.duration) : 0;
    const bkForm = await attached(c);
    if (wantsJson(req)) return { menu, max_guests: c.max_guests, meeting_provider: c.meeting_provider, name: c.name, description: c.description, timezone: c.timezone, duration_minutes: c.duration_minutes, calendar_type: c.calendar_type, capacity: c.capacity, recurrence_max: c.recurrence_max, questions: sc.questions.map(({ id, label, type, required, options }) => ({ id, label, type, required, options })), slots,
      durations, locations: placesOf(c).map(({ id, type, label }) => ({ id, type, label })), consent_text: c.consent_text || '', form: bkForm ? { title: bkForm.title, fields: bkForm.fields } : null, show_tz_picker: !!Number(c.show_tz_picker), widget_order: c.widget_order || 'date_first', button_text: c.button_text || '' };
    reply.code(status);
    const params = { service: want.service_id, addons: Array.isArray(want.addon_ids) ? want.addon_ids.join(',') : want.addon_ids, staff: want.staff_user_id, duration: pick, tz, embed: embed ? '1' : '' };
    // GHL-730 (Batch P): a link that carries the visitor's name and email (the member portal's Book button does)
    // opens the form already filled in. Extra values a caller passes win.
    const prefill = { name: String(req.query.name || '').slice(0, 160), email: String(req.query.email || '').slice(0, 200) };
    return await view(reply, { calendar: sc, slots, menu, want: { service_id: Number(req.query.service) || 0, addon_ids: String(req.query.addons || '').split(',').map(Number).filter(Boolean), staff_user_id: Number(req.query.staff) || 0 }, error: slots.error || null, requestKey: crypto.randomUUID(), prev: addDays(slots.date, -1), next: addDays(slots.date, 1),
      base, embed, tz, zones: zoneList(c, tz), durations, pickDuration: pick, locations: placesOf(c), bkForm, link: linkOf(base, params), payOn: await payOnFor(c), values: prefill, ...extra });
  }

  async function takeBooking(req, reply, c, { base }) {
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    const b = req.body || {};
    const embed = truthy(b.embed) && originsOf(c).length > 0;
    guardFrame(reply, originsOf(c), embed, hasPageCode(c));
    if (await limited(req, reply, `booking:${c.id}`, 12)) return reply;
    if (b.website) return json ? { received: true } : await view(reply, { calendar: cal.safeCalendar(c), receipt: { honeypot: true }, embed });
    // A form that came from a single-use link carries it: take the link before booking, give it back if the booking fails.
    let usedLink = '';
    if (b.otl) {
      if (!await otl.consume(String(b.otl), c.id)) { reply.code(409); return json ? { error: 'This booking link was already used or has expired' } : await view(reply, { calendar: cal.safeCalendar(c), error: 'This booking link was already used or has expired.', embed }); }
      usedLink = String(b.otl);
    }
    const bkForm = await attached(c);
    try {
      // Parity lane 4: answers to the calendar's questions (fields q1, q2... or an answers object), seats, and a repeat.
      const answers = { ...(b.answers && typeof b.answers === 'object' ? b.answers : {}) };
      for (const [k, v] of Object.entries(b)) if (/^q\d{1,2}$/.test(k)) answers[k] = v;
      // W3.1 D-A2-029: the attached form's answers come as f_<key> fields (or a form_answers object) and are typed by the form's own field types.
      const formAnswers = { ...(b.form_answers && typeof b.form_answers === 'object' && !Array.isArray(b.form_answers) ? b.form_answers : {}) };
      for (const [k, v] of Object.entries(b)) {
        const m = /^f_([a-z0-9_]{1,40})$/i.exec(k);
        if (!m || !bkForm) continue;
        const f = bkForm.fields.find((x) => x.key === m[1]);
        if (!f) continue;
        if (f.type === 'checkbox') formAnswers[f.key] = truthy(v);
        else if (f.type === 'number') { if (String(v).trim() !== '') formAnswers[f.key] = Number(v); }
        else if (String(v).trim() !== '') formAnswers[f.key] = String(v);
      }
      // W3.3 D-A2-027: a coupon the visitor typed is checked before anything is booked or held (same calendar's workspace only; one rate limit for guesses).
      const coupon = await checkCoupon(c, b.coupon);
      // Wave 2 lane 18: an event is picked by its id (its time comes from the event row, scoped to this calendar).
      let startAt = b.start_at;
      if (c.calendar_type === 'event' && b.event_id) {
        const ev = await one('SELECT start_ms FROM crm_calendar_events WHERE id=? AND calendar_id=? AND workspace_id=? AND cancelled_at IS NULL', [Number(b.event_id) || 0, c.id, c.workspace_id]);
        if (!ev) { const err = new Error('That event is no longer available'); err.crm = true; err.statusCode = 409; throw err; }
        startAt = new Date(Number(ev.start_ms)).toISOString();
      }
      // D-A5-079 (Batch P): the visitor's utm rides along (address bar first, then hidden form fields) so the
      // affiliate capture can credit a referred booking. Read only; the booking itself is unchanged.
      const utm = {};
      for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) { const v = req.query?.[k] ?? b[k]; if (v) utm[k] = String(v).slice(0, 200); }
      const receipt = await cal.bookPublic(c, { name: b.name, email: b.email, phone: b.phone, start_at: startAt, request_key: b.request_key, seats: b.seats, answers, recurrence: b.recurrence, repeat_freq: b.repeat_freq, repeat_interval: b.repeat_interval, repeat_count: b.repeat_count,
        service_id: b.service_id, addon_ids: b.addon_ids, staff_user_id: b.staff_user_id, event_id: b.event_id, guests: b.guests, duration: b.duration, location: b.location, consent: b.consent, form_answers: formAnswers, address: b.address, utm: Object.keys(utm).length ? utm : undefined }, linkBookingToFieldJob);
      try { const pay = await bookingPayOffer(c, receipt, { coupon }); if (pay) receipt.pay = pay; } catch (e) { req.log.error({ err: e }, 'booking payment offer failed'); } // the booking stands; it is held only when an offer was made
      // Lead Tracking (migration 530): one measured lead per booking, source from the visitor's UTM /
      // referring site and town from the booking address. Best-effort and idempotent (the appointment
      // is the ref), so a replayed booking key never double-counts and a register failure never costs the booking.
      await captureBookingLead(c, receipt, { ...classifySource({ referrer: req.headers?.referer || '', utmSource: utm.utm_source, utmMedium: utm.utm_medium, utmCampaign: utm.utm_campaign }), town: classifyTown(b.address || ''), channel: 'form' });
      if (json) return receipt;
      return await view(reply, { calendar: cal.safeCalendar(c), embed, base, noticesOn: await hasNotices(c), receipt: { ...receipt, label: cal.localLabel(receipt.start_at, c.timezone), labels: receipt.series ? receipt.series.occurrences.map((o) => cal.localLabel(o.start_at, c.timezone)) : null } });
    } catch (e) {
      if (usedLink) await otl.release(usedLink); // the booking did not happen: the link is still good
      if (!e.crm) { req.log.error({ err: e }, 'public booking failed'); return reply.code(500).send({ error: 'server_error', message: 'Your booking could not be saved. Please try again.' }); }
      reply.code(e.statusCode);
      if (json) return { error: e.message };
      const want = wantFrom(b);
      const tz = zoneOf(c, b.tz);
      const slots = present(c, await slotsFor(c, String(b.start_at || '').slice(0, 10), 0, want), tz);
      const durations = W31.allowedDurations(c);
      const pick = durations.includes(Number(b.duration)) ? Number(b.duration) : 0;
      const params = { service: want.service_id, addons: b.addon_ids, staff: b.staff_user_id, duration: pick, tz, embed: embed ? '1' : '' };
      return await view(reply, { calendar: cal.safeCalendar(c), slots, menu: await publicMenu(c), want: { service_id: Number(b.service_id) || 0, addon_ids: String(b.addon_ids || '').split(',').map(Number).filter(Boolean), staff_user_id: Number(b.staff_user_id) || 0 }, error: e.message, otl: usedLink, requestKey: crypto.randomUUID(),
        values: { address: b.address, guests: b.guests, name: b.name, email: b.email, phone: b.phone, seats: b.seats, repeat_freq: b.repeat_freq, repeat_count: b.repeat_count, location: b.location, consent: b.consent, coupon: b.coupon, ...Object.fromEntries(Object.entries(b).filter(([k]) => /^(q\d{1,2}|f_[a-z0-9_]{1,40})$/i.test(k))) },
        prev: addDays(slots.date, -1), next: addDays(slots.date, 1), base, embed, tz, zones: zoneList(c, tz), durations, pickDuration: pick, locations: placesOf(c), bkForm, payOn: await payOnFor(c), link: linkOf(base, params) });
    }
  }

  // A single-use link (workflow action "Generate One Time Booking Link"): the calendar's booking page for one contact, usable once.
  app.get('/b/o/:otl', async (req, reply) => {
    const link = await otl.readLink(req.params.otl);
    guardFrame(reply, [], false);
    if (!link) { reply.code(404); return wantsJson(req) ? { error: 'This booking link was already used or has expired' } : await view(reply, { calendar: null }); }
    if (await limited(req, reply, `booking-otl:${link.calendar_id}`, 60)) return reply;
    const c = await one('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=? AND active=1 AND deleted_at IS NULL', [link.calendar_id, link.workspace_id]);
    if (!c) { reply.code(404); return await view(reply, { calendar: null }); }
    const slots = await slotsFor(c, String(req.query.date || ''));
    if (wantsJson(req)) return { name: c.name, timezone: c.timezone, duration_minutes: c.duration_minutes, single_use: true, slots };
    return await view(reply, { calendar: cal.safeCalendar(c), payOn: await payOnFor(c), slots, requestKey: crypto.randomUUID(), prev: addDays(slots.date, -1), next: addDays(slots.date, 1), otl: req.params.otl, values: { name: link.name, email: link.email || '', phone: link.phone || '' }, base: `/b/${c.token}`, durations: [], locations: placesOf(c), bkForm: await attached(c), link: linkOf(`/b/${c.token}`, {}) });
  });

  // The embed loader: builds the sandboxed iframe where the script tag sits. The token is checked here and baked into the script.
  app.get('/b/:token/embed.js', async (req, reply) => {
    const token = String(req.params.token || '');
    if (!W31.CAL_TOKEN_RE.test(token)) return reply.code(404).send({ error: 'This booking calendar is unavailable' });
    if (!await consumeRateLimit(`booking-loader:${req.ip}`, { limit: 600, seconds: 600 })) return reply.code(429).header('Retry-After', '600').send({ error: 'rate_limited' });
    return reply.type('application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('X-Content-Type-Options', 'nosniff').header('Cross-Origin-Resource-Policy', 'cross-origin').send(W31.loaderJs(token));
  });

  app.get('/b/:token', async (req, reply) => {
    const c = await cal.publicCalendar(req.params.token);
    if (!c) { guardFrame(reply, [], false); reply.code(404); return wantsJson(req) ? { error: 'This booking calendar is unavailable' } : await view(reply, { calendar: null }); }
    if (await limited(req, reply, `booking-slots:${c.id}`, 120)) return reply;
    return showPage(req, reply, c, { base: `/b/${c.token}`, embed: req.query.embed === '1' });
  });
  app.post('/b/:token', async (req, reply) => {
    const c = await cal.publicCalendar(req.params.token);
    if (!c) return reply.code(404).send({ error: 'This booking calendar is unavailable' });
    return takeBooking(req, reply, c, { base: `/b/${c.token}` });
  });

  // W3.1 D-A2-090: the readable address. The workspace key picks the workspace, the slug the calendar; both are checked before any query.
  app.get('/book/:key/:slug', async (req, reply) => {
    const c = await cal.publicCalendarBySlug(req.params.key, req.params.slug);
    // W3.2 F-057: the same address may name a calendar group (a calendar always wins; a group cannot take a calendar's address). The page is a chooser: each calendar links to its own booking page.
    if (!c) {
      const g = await w32.publicGroup(req.params.key, req.params.slug);
      if (g) {
        const embed = req.query.embed === '1';
        const common = g.calendars.length ? originsOf(g.calendars[0]).filter((o) => g.calendars.every((x) => originsOf(x).includes(o))) : [];
        guardFrame(reply, common, embed);
        if (await limited(req, reply, `booking-group:${g.id}`, 120)) return reply;
        const withEmbed = (href) => (embed ? `${href}${href.includes('?') ? '&' : '?'}embed=1` : href);
        if (wantsJson(req)) return { name: g.name, description: g.description, calendars: g.calendars.map((x) => ({ name: x.name, staff: x.staff, duration_minutes: x.duration_minutes, path: x.href })) };
        return reply.view('public/booking.ejs', {
          title: g.name, calendar: null, receipt: null, appointment: null, manage: null, values: {}, menu: null, want: {}, slots: null, error: null, base: '/', embed, noticesOn: false, changeClosed: null, richDesc: '', payOn: false, tz: '', zones: [], durations: [], pickDuration: 0, locations: [], bkForm: null, link: () => '', prev: null, next: null, requestKey: '', customerDoc: embed,
          accentStyle: g.calendars.length ? W31.colorStyle(g.calendars[0].widget_color) : '', heading: g.name, groupDesc: W31.richText(g.description),
          list: g.calendars.map((x) => ({ name: x.name, duration_minutes: x.duration_minutes, staff: x.staff, desc: W31.richText(x.description), href: withEmbed(x.href) })),
        }, { layout: 'layout-public.ejs' });
      }
      guardFrame(reply, [], false); reply.code(404); return wantsJson(req) ? { error: 'This booking calendar is unavailable' } : await view(reply, { calendar: null });
    }
    if (await limited(req, reply, `booking-slots:${c.id}`, 120)) return reply;
    return showPage(req, reply, c, { base: `/book/${req.params.key}/${c.slug}`, embed: req.query.embed === '1' });
  });
  app.post('/book/:key/:slug', async (req, reply) => {
    const c = await cal.publicCalendarBySlug(req.params.key, req.params.slug);
    if (!c) return reply.code(404).send({ error: 'This booking calendar is unavailable' });
    return takeBooking(req, reply, c, { base: `/book/${req.params.key}/${c.slug}` });
  });
  // W3.1 D-A2-033: several calendars on one page. Only calendars that have a readable address can be listed; the page may be framed only by
  // the websites that every listed calendar allows.
  app.get('/book/:key', async (req, reply) => {
    const slugs = String(req.query.c || '').split(/[\s,]+/).filter(Boolean);
    const cals = await cal.publicCalendarsBySlugs(req.params.key, slugs);
    const embed = req.query.embed === '1';
    const common = cals.length ? originsOf(cals[0]).filter((o) => cals.every((c) => originsOf(c).includes(o))) : [];
    guardFrame(reply, common, embed);
    if (!cals.length) reply.code(404);
    if (wantsJson(req)) return { calendars: cals.map((c) => ({ name: c.name, slug: c.slug, duration_minutes: c.duration_minutes, path: `/book/${req.params.key}/${c.slug}` })) };
    if (await limited(req, reply, `booking-list:${req.params.key}`, 120)) return reply;
    return reply.view('public/booking.ejs', {
      title: 'Book an appointment', calendar: null, receipt: null, appointment: null, manage: null, values: {}, menu: null, want: {}, slots: null, error: null, base: '/', embed, noticesOn: false, changeClosed: null, richDesc: '', payOn: false, tz: '', zones: [], durations: [], pickDuration: 0, locations: [], bkForm: null, link: () => '', prev: null, next: null, requestKey: '', customerDoc: embed,
      accentStyle: cals.length ? W31.colorStyle(cals[0].widget_color) : '', list: cals.map((c) => ({ name: c.name, duration_minutes: c.duration_minutes, desc: W31.richText(c.description), href: `/book/${req.params.key}/${c.slug}${embed ? '?embed=1' : ''}` })),
    }, { layout: 'layout-public.ejs' });
  });

  app.get('/b/:token/manage/:id', async (req, reply) => {
    guardFrame(reply, [], false);
    const c = await cal.publicCalendar(req.params.token);
    if (!c) { reply.code(404); return await view(reply, { calendar: null }); }
    if (await limited(req, reply, `booking-manage:${c.id}`, 40)) return reply;
    try {
      const a = await cal.verifyCapability(c, req.params.id, String(req.query.t || ''));
      const appointment = { ...cal.safeAppointment(a), series_upcoming: await cal.seriesUpcoming(a), label: cal.localLabel(new Date(Number(a.start_ms)).toISOString(), c.timezone) };
      if (wantsJson(req)) return appointment;
      const changeClosed = W31.cutoffProblem(c.change_cutoff_hours, a.start_ms); // W3.1 GHL-067
      const slots = a.status === 'cancelled' || a.event_id != null || changeClosed ? null : await slotsFor(c, String(req.query.date || cal.localDate(Number(a.start_ms), c.timezone)), a.id, cal.wantOf(a));
      return await view(reply, { calendar: cal.safeCalendar(c), appointment, manage: { t: String(req.query.t) }, slots, changeClosed, prev: slots ? addDays(slots.date, -1) : null, next: slots ? addDays(slots.date, 1) : null });
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      return wantsJson(req) ? { error: e.message } : await view(reply, { calendar: cal.safeCalendar(c), error: e.message });
    }
  });

  app.post('/b/:token/manage/:id', async (req, reply) => {
    guardFrame(reply, [], false);
    const c = await cal.publicCalendar(req.params.token);
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    if (!c) return reply.code(404).send({ error: 'This booking calendar is unavailable' });
    if (await limited(req, reply, `booking-manage:${c.id}`, 20)) return reply;
    const b = req.body || {};
    try {
      const out = b.action === 'reschedule'
        ? await cal.publicReschedule(c, req.params.id, String(b.t || ''), { start_at: b.start_at, expected_start_at: b.expected_start_at })
        : b.action === 'cancel' ? await cal.publicCancel(c, req.params.id, String(b.t || ''), { scope: b.scope === 'series' ? 'series' : 'one' }) : null;
      if (!out) return reply.code(400).send({ error: 'Choose cancel or reschedule' });
      if (json) return { id: out.id, status: out.status, start_at: out.start_at, end_at: out.end_at, ...(out.cancelled ? { cancelled: out.cancelled } : {}) };
      return reply.redirect(`/b/${c.token}/manage/${req.params.id}?t=${encodeURIComponent(String(b.t))}`, 303);
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      return json ? { error: e.message } : await view(reply, { calendar: cal.safeCalendar(c), error: e.message });
    }
  });
}
