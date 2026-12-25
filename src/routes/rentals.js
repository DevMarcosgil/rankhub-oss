// Public rental pages (GHL parity wave 2, lane 18; REA-016): /r/<token> shows a listing, prices a stay from the owner's own
// rate and fees, and books it. The business behind a token is resolved on the server only. Rate limited per IP. Nothing is
// emailed or texted: the confirmation page is the receipt. Payment is not taken here.
import crypto from 'node:crypto';
import * as rentals from '../crm/rentals.js';
import { consumeRateLimit, wantsJson } from '../security.js';

const today = () => new Date().toISOString().slice(0, 10);
const plus = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

let rentalPageHandler = null;
export const rentalPage = (req, reply) => rentalPageHandler(req, reply);

export default async function rentalRoutes(app) {
  const view = (reply, data) => reply.view('public/rental.ejs', { title: data.listing?.name || 'Rental unavailable', error: null, receipt: null, quote: null, values: {}, booked: [], bkForm: null, ...data }, { layout: 'layout-public.ejs' });
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    return true;
  };
  // What the page shows for the dates asked about; a bad date or a stay the listing does not allow is a message, not a crash.
  async function look(listing, q) {
    const out = { quote: null, error: null };
    if (!q.start) return out;
    if (listing.rate_unit !== 'hour' && !q.end) return out; // Batch R2 D-A2-099: an hourly listing prices from one day and its times
    try { out.quote = await rentals.quoteFor(listing, { start: q.start, end: q.end, guests: q.guests, addon_ids: q.addons ?? q.addon_ids, variant_id: q.variant_id, start_time: q.start_time, end_time: q.end_time }); }
    catch (e) { if (!e.crm) throw e; out.error = e.message; }
    return out;
  }
  // W3.3: with CRM_RENTAL_UNITS on, a night is listed only when every unit is taken (or it is blocked); off, every stay and block as before.
  const bookedFor = (listing) => rentals.unavailableSpans(listing, today(), plus(today(), 366));
  // Lane B D-A2-029 (CRM_RENTAL_FORMS): the listing's form answers come as f_<key> fields (or a form_answers object), typed by the form's
  // own field types; the form's rules check them when the stay is booked. Off (or no form on the listing): nothing is read, as before.
  const truthy = (v) => v === true || v === '1' || v === 'on' || v === 'true';
  function answersFrom(b, form) {
    if (!form) return undefined;
    const out = { ...(b.form_answers && typeof b.form_answers === 'object' && !Array.isArray(b.form_answers) ? b.form_answers : {}) };
    // One value per question, typed as the form's own rules expect it: yes or no (checkbox, consent), a number (number, rating), a list
    // (multiselect: several boxes with one name), an object (address: f_<key>_street, _city, _state, _zip) or text.
    for (const f of form.fields) {
      if (!/^[a-z0-9_]{1,40}$/i.test(f.key)) continue;
      const n = `f_${f.key}`;
      if (f.type === 'address') {
        const parts = Object.fromEntries(['street', 'city', 'state', 'zip'].map((k) => [k, String(b[`${n}_${k}`] ?? '').trim()]).filter(([, s]) => s));
        if (Object.keys(parts).length) out[f.key] = parts;
        continue;
      }
      const v = b[n];
      if (v === undefined) continue;
      if (f.type === 'checkbox' || f.type === 'consent') out[f.key] = [].concat(v).some(truthy);
      else if (f.type === 'number' || f.type === 'rating') { if (String(v).trim() !== '') out[f.key] = Number(v); }
      else if (f.type === 'multiselect') { const list = [].concat(v).map((s) => String(s).trim()).filter(Boolean); if (list.length) out[f.key] = list; }
      else if (String(v).trim() !== '') out[f.key] = String(v);
    }
    return out;
  }
  const formValues = (b) => Object.fromEntries(Object.entries(b).filter(([k]) => /^f_[a-z0-9_]{1,40}$/i.test(k)).map(([k, v]) => [k, Array.isArray(v) ? v.map(String) : String(v)]));

  // GET /r/<token> is registered once, by src/routes/field-share.js (photo reports share that path); it hands rental tokens here.
  rentalPageHandler = async (req, reply) => {
    const listing = await rentals.publicListing(req.params.token);
    if (!listing) { reply.code(404); return wantsJson(req) ? { error: 'This listing is unavailable' } : view(reply, { listing: null }); }
    if (await limited(req, reply, `rental-view:${listing.id}`, 120)) return reply;
    const { quote, error } = await look(listing, req.query);
    const booked = await bookedFor(listing);
    const bkForm = await rentals.guestForm(listing); // lane B D-A2-029: null while CRM_RENTAL_FORMS is off
    if (wantsJson(req)) return { name: listing.name, description: listing.description, nightly_cents: listing.nightly_cents, min_nights: listing.min_nights, max_nights: listing.max_nights, max_guests: listing.max_guests, fees: listing.fees, addons: listing.addons, booked, quote, error, ...(listing.rate_unit ? { rate_unit: listing.rate_unit } : {}), ...(listing.variants ? { variants: listing.variants } : {}), ...(bkForm ? { form: { title: bkForm.title, fields: bkForm.fields } } : {}) };
    return view(reply, { listing, quote, error, booked, bkForm, values: { start: req.query.start, end: req.query.end, guests: req.query.guests, variant_id: req.query.variant_id, start_time: req.query.start_time, end_time: req.query.end_time }, requestKey: crypto.randomUUID() });
  };

  // W3.2 D-A2-040: the guest's own page for one stay, reached by the link in the confirmation (/r/<listing token>/stay/<id>?t=<HMAC>). Without the right ?t= it is a plain 404,
  // the same as a stay that does not exist. Nothing here shows another guest's details, and the page is never framed, cached or passed on in a Referer.
  const stayHeaders = (reply) => reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer').header('X-Frame-Options', 'DENY').header('Content-Security-Policy', "frame-ancestors 'none'");
  const stayView = (reply, data) => view(reply, { stay: null, stayToken: '', ...data });
  app.get('/r/:token/stay/:id', async (req, reply) => {
    stayHeaders(reply);
    const listing = await rentals.listingForStay(req.params.token);
    if (!listing) { reply.code(404); return wantsJson(req) ? { error: 'This stay link is unavailable' } : stayView(reply, { listing: null }); }
    if (await limited(req, reply, `rental-stay:${listing.id}`, 40)) return reply;
    const stay = await rentals.publicStay(listing, req.params.id, String(req.query.t || ''));
    if (!stay) { reply.code(404); return wantsJson(req) ? { error: 'This stay link is unavailable' } : stayView(reply, { listing: null }); }
    if (wantsJson(req)) return stay;
    return stayView(reply, { listing, stay, stayToken: String(req.query.t) });
  });
  app.post('/r/:token/stay/:id', async (req, reply) => {
    stayHeaders(reply);
    const listing = await rentals.listingForStay(req.params.token);
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    if (!listing) return reply.code(404).send({ error: 'This stay link is unavailable' });
    if (await limited(req, reply, `rental-stay-cancel:${listing.id}`, 10)) return reply;
    const b = req.body || {};
    try {
      const out = await rentals.cancelStayPublic(listing, req.params.id, String(b.t || ''));
      if (json) return { id: out.id, status: out.status };
      return reply.redirect(`/r/${listing.token}/stay/${out.id}?t=${encodeURIComponent(String(b.t))}`, 303);
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'guest rental cancel failed'); return reply.code(500).send({ error: 'server_error', message: 'Your stay could not be cancelled. Please try again.' }); }
      reply.code(e.statusCode);
      if (json) return { error: e.message };
      const stay = e.statusCode === 404 ? null : await rentals.publicStay(listing, req.params.id, String(b.t || ''));
      return stayView(reply, { listing: stay ? listing : null, stay, stayToken: String(b.t || ''), error: e.message });
    }
  });

  app.post('/r/:token', async (req, reply) => {
    const listing = await rentals.publicListing(req.params.token);
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    if (!listing) return reply.code(404).send({ error: 'This listing is unavailable' });
    if (await limited(req, reply, `rental-book:${listing.id}`, 10)) return reply;
    const b = req.body || {};
    if (b.website) return json ? { received: true } : view(reply, { listing, receipt: { honeypot: true } }); // bots: accept, store nothing
    const bkForm = await rentals.guestForm(listing);
    try {
      const formAnswers = answersFrom(b, bkForm);
      const r = await rentals.bookStayPublic(listing, { name: b.name, email: b.email, phone: b.phone, start: b.start, end: b.end, guests: b.guests, addon_ids: b.addon_ids ?? b.addons, notes: b.notes, request_key: b.request_key, variant_id: b.variant_id, start_time: b.start_time, end_time: b.end_time, ...(formAnswers ? { form_answers: formAnswers } : {}) });
      return json ? r : view(reply, { listing, receipt: r });
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'public rental booking failed'); return reply.code(500).send({ error: 'server_error', message: 'Your booking could not be saved. Please try again.' }); }
      reply.code(e.statusCode);
      if (json) return { error: e.message };
      const { quote } = await look(listing, b);
      return view(reply, { listing, quote, error: e.message, bkForm, booked: await bookedFor(listing), values: { start: b.start, end: b.end, guests: b.guests, name: b.name, email: b.email, phone: b.phone, notes: b.notes, variant_id: b.variant_id, start_time: b.start_time, end_time: b.end_time, ...(bkForm ? formValues(b) : {}) }, requestKey: crypto.randomUUID() });
    }
  });
}
