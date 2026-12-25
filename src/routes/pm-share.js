// src/routes/pm-share.js — realty field RF3 (routes 19 and 20) and RF5 (routes 17 and 18): the owner portal /share/owner/<32 hex> and the tenant portal /share/tenant/<32 hex>, and Property Management RF7 (route 22, the seller's showing card /share/showing/<32 hex>).
// Public: the
// /share/ prefix skips the login check (src/security.js isPublicPath). What the page shows is decided in
// src/pm/portal.js; the decision is src/pm/approvals.js decideFromPortal. Reads are limited per address like the
// customer portal (security.consumeRateLimit, 300 per 15 minutes); the approval POST is limited per token in process
// memory with the API-key limiter's shape (src/api/keys.js rateCheck): OWNER_POSTS_PER_MIN per token per minute, 429
// with Retry-After when exceeded, after the same per-address limiter as the reads and only for a well-formed token (32 hex),
// so a stream of random tokens opens no windows. Every rendered <form> carries the CSRF field (src/security.js). Nothing is sent.
import { consumeRateLimit, wantsJson } from '../security.js';
import { rateCheck } from '../api/keys.js';
import * as portal from '../pm/portal.js';
import { decideFromPortal } from '../pm/approvals.js';
import * as tenantPortal from '../pm/tenant-portal.js'; // realty field RF5: routes 17 and 18
import { attachResidentMedia, repairMedia } from '../pm/repair-media.js';
import { mountMovePortal } from '../pm/moves-portal.js';
import { hasMoveServices } from '../pm/moves-requests.js';
import { residentInbox } from '../pm/resident-inbox.js';
import { appsFor } from '../entitlements.js';
import { businessDay } from '../field/store.js';
import { amenityWorkspace, hasResidentCalendar } from '../pm/amenities.js';
import { money } from '../field/store.js';
import { ingestUpload } from '../field/photo-ingest.js';
import * as sellerCard from '../pm/seller-card.js'; // Property Management RF7: route 22

export const OWNER_POSTS_PER_MIN = 10;
const TOKEN = /^[a-f0-9]{32}$/;
export const portalRate = (token) => rateCheck({ id: `pm-owner:${String(token)}`, rate_per_min: OWNER_POSTS_PER_MIN });
// Realty field RF5: the tenant portal's POSTs (item answers, photos, the renewal signing link), per token per minute.
export const TENANT_POSTS_PER_MIN = 30;
export const tenantRate = (token) => rateCheck({ id: `pm-tenant:${String(token)}`, rate_per_min: TENANT_POSTS_PER_MIN });
const TENANT_LIMITS = { fileSize: 25 * 1024 * 1024, files: 2, fields: 20, fieldSize: 64 * 1024, parts: 30 }; // per call, images only (guest mode)
const TENANT_SAVED = { item: 'Saved. Thank you.', photo: 'Photo added.' };
const SAVED = { approved: 'Thank you. The work can go ahead.', declined: 'Thank you. We have your answer; that work order is canceled.' };
// Property Management RF7: the seller's showing card's answers, per token per minute (the owner portal's figure).
export const SELLER_POSTS_PER_MIN = 10;
export const sellerRate = (token) => rateCheck({ id: `pm-seller:${String(token)}`, rate_per_min: SELLER_POSTS_PER_MIN });
const SELLER_SAVED = { approved: 'Thank you. The showing is approved.', declined: 'Thank you. The showing is declined and the time is released.' };

export default async function pmSharePages(app) {
  const slow = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Too many requests. Try again in a few minutes.' });
    return true;
  };
  const gone = (req, reply) => {
    reply.code(404);
    if (wantsJson(req)) return { error: 'not_found', message: 'This portal is not available.' };
    return reply.view('public/share-missing.ejs', { title: 'Not available', what: 'portal', customerDoc: true, embed: true }, { layout: 'layout-public.ejs' });
  };
  const headers = (reply) => reply.header('X-Robots-Tag', 'noindex').header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
  const page = (reply, vm) => reply.view('public/owner-portal.ejs', { ...vm, customerDoc: true, embed: true }, { layout: 'layout-public.ejs' });

  app.get('/share/owner/:token', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-owner', 300)) return reply;
    const link = await portal.readOwnerLink(req.params.token);
    if (!link) return gone(req, reply);
    const vm = await portal.ownerView(link, { flash: SAVED[String(req.query.saved || '')] || '' });
    if (wantsJson(req)) return vm;
    await portal.bumpOwnerViews(link);
    return page(reply, vm);
  });
  app.get('/share/owner/:token/thumb/:id', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-owner-thumb', 3000)) return reply;
    const link = await portal.readOwnerLink(req.params.token);
    const t = link ? await portal.ownerThumb(link, req.params.id) : null;
    if (!t) return reply.code(404).send({ error: 'not_found' });
    return reply.type(t.mime).header('X-Content-Type-Options', 'nosniff').header('X-Robots-Tag', 'noindex').send(t.buffer);
  });
  app.get('/share/owner/:token/doc/:id', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-owner-doc', 300)) return reply;
    const link = await portal.readOwnerLink(req.params.token);
    const d = link ? await portal.ownerDocument(link, req.params.id) : null;
    if (!d) return reply.code(404).send({ error: 'not_found' });
    const name = String(d.doc.name || 'document').replace(/[^A-Za-z0-9._ -]+/g, '_').slice(0, 120) || 'document';
    return reply.header('Content-Disposition', `attachment; filename="${name}"`).header('Cache-Control', 'private, no-store').header('Content-Security-Policy', "sandbox; default-src 'none'")
      .header('X-Content-Type-Options', 'nosniff').header('X-Robots-Tag', 'noindex').type('application/octet-stream').send(d.bytes);
  });
  // Route 20: approve or decline with a note. The decision is logged on the job and in crm_activity (decideFromPortal).
  app.post('/share/owner/:token/approval/:id', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-owner-post', 300)) return reply;
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return gone(req, reply); // not counted: a per-token window only opens for a well-formed token
    const rl = portalRate(token);
    if (!rl.ok) return reply.code(429).header('Retry-After', String(rl.resetSec)).send({ error: 'rate_limited', message: 'Too many answers in a minute. Wait a moment and try again.' });
    const link = await portal.readOwnerLink(token);
    if (!link) return gone(req, reply);
    const b = req.body || {};
    try {
      const out = await decideFromPortal(link, req.params.id, { decision: b.decision, note: b.note });
      if (wantsJson(req)) return out;
      return reply.redirect(`/share/owner/${token}?saved=${out.status}`, 303);
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      if (wantsJson(req)) return { error: e.message };
      return page(reply, await portal.ownerView(link, { error: e.message }));
    }
  });
  // ---------- realty field RF5: the tenant portal (routes 17 and 18) ----------
  const tenantPage = (reply, vm) => reply.view('public/tenant-portal.ejs', { ...vm, customerDoc: true, embed: true }, { layout: 'layout-public.ejs' });
  // A POST: the per-address limiter, a well-formed token (no window opens for a random one), the per-token limiter, a live link.
  async function tenantPost(req, reply) {
    headers(reply);
    if (await slow(req, reply, 'pm-tenant-post', 300)) return { done: reply };
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return { done: await gone(req, reply) };
    const rl = tenantRate(token);
    if (!rl.ok) return { done: reply.code(429).header('Retry-After', String(rl.resetSec)).send({ error: 'rate_limited', message: 'Too many changes in a minute. Wait a moment and try again.' }) };
    const link = await tenantPortal.readTenantLink(token);
    if (!link) return { done: await gone(req, reply) };
    return { link, token };
  }
  mountMovePortal(app, {tenantPost,slow,headers,gone});
  async function tenantError(req, reply, link, e) {
    if (!e.crm) throw e;
    reply.code(e.statusCode);
    if (wantsJson(req)) return { error: e.message };
    return tenantPage(reply, await tenantPortal.tenantView(link, { error: e.message }));
  }
  app.get('/share/tenant/:token', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-tenant', 300)) return reply;
    const link = await tenantPortal.readTenantLink(req.params.token);
    if (!link) return gone(req, reply);
    const vm = await tenantPortal.tenantView(link, { flash: TENANT_SAVED[String(req.query.saved || '')] || '' });
    const today = businessDay().date;
    if (vm.lease.start_on <= today && (!vm.lease.end_on || vm.lease.end_on >= today) && (await appsFor(link.workspace_id)).has('pm')) {
      vm.inbox = tenantPortal.tenantPath(link.token) + '/inbox';
      if (await hasMoveServices(link)) vm.moveServices = tenantPortal.tenantPath(link.token) + '/moves';
      await attachResidentMedia(link, vm.requests);
      if (await hasResidentCalendar(link)) vm.calendar = tenantPortal.tenantPath(link.token) + '/amenities';
    }
    if (wantsJson(req)) return vm;
    await tenantPortal.bumpTenantViews(link);
    return tenantPage(reply, vm);
  });
  app.get('/share/tenant/:token/request/:request/media/:file', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-tenant-attachment', 1800)) return reply;
    const link = await tenantPortal.readTenantLink(req.params.token);
    return link ? repairMedia(req, reply, link) : gone(req, reply);
  });
  app.post('/share/tenant/:token/request/:request/media', {config: {rawMultipart: true}}, async (req, reply) => {
    const p = await tenantPost(req, reply);
    if (p.done !== undefined) return p.done;
    return repairMedia(req, reply, p.link);
  });
  async function inboxPage(req, reply, link) {
    const portal = tenantPortal.tenantPath(link.token);
    const base = portal + '/inbox';
    const post = req.method === 'POST';
    const render = (model, problem = null) => reply.view('pm/resident-inbox-portal.ejs', {
      ...model, title: 'Messages and feedback', customerDoc: true, embed: true, base, portal, problem
    }, {layout: 'layout-public.ejs'});
    try {
      const model = await residentInbox(link, post ? req.body || {} : req.query, post);
      if (post) return reply.redirect(base + '?saved=' + model.saved, 303);
      return render(model);
    } catch (e) {
      if (!e.crm) throw e;
      if (e.statusCode === 404) return gone(req, reply);
      reply.code(e.statusCode);
      if (wantsJson(req)) return {error: e.message};
      try {
        return render(await residentInbox(link, {}, false), e.message);
      } catch (retry) {
        if (retry.crm && retry.statusCode === 404) return gone(req, reply);
        throw retry;
      }
    }
  }
  app.get('/share/tenant/:token/inbox', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-tenant', 300)) return reply;
    const link = await tenantPortal.readTenantLink(req.params.token);
    return link ? inboxPage(req, reply, link) : gone(req, reply);
  });
  app.post('/share/tenant/:token/inbox', async (req, reply) => {
    const p = await tenantPost(req, reply);
    return p.done || inboxPage(req, reply, p.link);
  });

  // Calendar entries use the existing revocable lease link and its per-address and per-token limits.
  async function residentCalendar(req, reply, link) {
    const base = tenantPortal.tenantPath(link.token) + '/amenities';
    const post = req.method === 'POST';
    const input = post ? req.body || {} : req.query;
    const render = (model, problem = null) => reply.view('pm/amenities.ejs', {
      ...model, title: 'Amenity reservations', classic: true, customerDoc: true, embed: true,
      portal: tenantPortal.tenantPath(link.token), money, base, problem
    }, {layout: 'layout-public.ejs'});
    try {
      const model = await amenityWorkspace({link, input, post, base});
      if (model.redirect) return reply.redirect(model.redirect, 303);
      return render(model);
    } catch (e) {
      if (!e.crm) throw e;
      if (e.statusCode === 404) return gone(req, reply);
      reply.code(e.statusCode);
      if (wantsJson(req)) return {error: e.message};
      // Never echo a forged property, lease, or customer-supplied URL on an error.
      try {
        const model = await amenityWorkspace({link, base, post: false, input: {}});
        return render(model, e.message);
      } catch (retry) {
        if (retry.crm && retry.statusCode === 404) return gone(req, reply);
        throw retry;
      }
    }
  }
  app.get('/share/tenant/:token/amenities', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-tenant', 300)) return reply;
    const link = await tenantPortal.readTenantLink(req.params.token);
    return link ? residentCalendar(req, reply, link) : gone(req, reply);
  });
  app.post('/share/tenant/:token/amenities', async (req, reply) => {
    const p = await tenantPost(req, reply);
    return p.done || residentCalendar(req, reply, p.link);
  });
  app.get('/share/tenant/:token/open/:id', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-tenant-open', 120)) return reply;
    const link = await tenantPortal.readTenantLink(req.params.token);
    const to = link ? await tenantPortal.tenantOpenInvoice(link, req.params.id) : null;
    if (!to) return gone(req, reply);
    return reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer').redirect(to, 303);
  });
  app.get('/share/tenant/:token/thumb/:id', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-tenant-thumb', 3000)) return reply;
    const link = await tenantPortal.readTenantLink(req.params.token);
    const t = link ? await tenantPortal.tenantThumb(link, req.params.id) : null;
    if (!t) return reply.code(404).send({ error: 'not_found' });
    return reply.type(t.mime).header('X-Content-Type-Options', 'nosniff').header('X-Robots-Tag', 'noindex').send(t.buffer);
  });
  app.get('/share/tenant/:token/doc/:id', async (req, reply) => {
    headers(reply);
    if (await slow(req, reply, 'pm-tenant-doc', 300)) return reply;
    const link = await tenantPortal.readTenantLink(req.params.token);
    const d = link ? await tenantPortal.tenantDocument(link, req.params.id) : null;
    if (!d) return reply.code(404).send({ error: 'not_found' });
    const name = String(d.doc.name || 'document').replace(/[^A-Za-z0-9._ -]+/g, '_').slice(0, 120) || 'document';
    return reply.header('Content-Disposition', `attachment; filename="${name}"`).header('Cache-Control', 'private, no-store').header('Content-Security-Policy', "sandbox; default-src 'none'")
      .header('X-Content-Type-Options', 'nosniff').header('X-Robots-Tag', 'noindex').type('application/octet-stream').send(d.bytes);
  });
  // Route 18: an item's answer or done box on the lease's own scheduled move-in or move-out.
  app.post('/share/tenant/:token/inspection', async (req, reply) => {
    const p = await tenantPost(req, reply);
    if (p.done !== undefined) return p.done;
    const b = req.body || {};
    try {
      const out = await tenantPortal.tenantFillItem(p.link, { inspection_id: b.inspection_id, item_id: b.item_id, done: b.done, value: b.value });
      if (wantsJson(req)) return out;
      return reply.redirect(`/share/tenant/${p.token}?saved=item#inspection-${out.inspection_id}`, 303);
    } catch (e) { return tenantError(req, reply, p.link, e); }
  });
  // Route 18: a photo on an item, a guest upload (images only, time-stamped by the server, no login). The page posts it
  // with fetch and the x-csrf-token header (a multipart body on a public path is not parsed before the CSRF check).
  app.post('/share/tenant/:token/inspection/photo', { config: { rawMultipart: true } }, async (req, reply) => {
    const p = await tenantPost(req, reply);
    if (p.done !== undefined) return p.done;
    try {
      const extra = { job_id: 'pending' }; // guest mode wants a job before it reads the form; resolve sets the real one
      const out = await ingestUpload(req, {
        guest: true, extra, limits: TENANT_LIMITS,
        resolve: async (fields) => { const target = await tenantPortal.tenantPhotoTarget(p.link, fields); Object.assign(extra, target.extra); return target.scope; },
      });
      if (!out) return reply;
      return { id: out.id, duplicate: out.duplicate };
    } catch (e) {
      if (e.crm || e.statusCode) return reply.code(e.statusCode || 400).send({ error: e.statusCode === 413 ? 'too_large' : e.statusCode === 415 ? 'unsupported_type' : e.statusCode === 404 ? 'not_found' : 'bad_request', message: e.message });
      throw e;
    }
  });
  // Route 17: "Review and sign" on a pending renewal offer opens a one-time signing link.
  app.post('/share/tenant/:token/renewal/sign', async (req, reply) => {
    const p = await tenantPost(req, reply);
    if (p.done !== undefined) return p.done;
    try {
      const out = await tenantPortal.signRenewal(p.link);
      if (wantsJson(req)) return out;
      return reply.redirect(out.url, 303);
    } catch (e) { return tenantError(req, reply, p.link, e); }
  });
  // ---------- Property Management RF7: the seller's showing card (route 22) ----------
  const sellerPage = (reply, vm) => reply.view('public/seller-card.ejs', { ...vm, customerDoc: true, embed: true }, { layout: 'layout-public.ejs' });
  app.get('/share/showing/:token', async (req, reply) => {
    if (await slow(req, reply, 'pm-seller', 300)) return reply;
    const link = await sellerCard.readSellerLink(req.params.token);
    if (!link) return gone(req, reply);
    const vm = await sellerCard.sellerView(link, { flash: SELLER_SAVED[String(req.query.saved || '')] || '' });
    headers(reply);
    if (wantsJson(req)) return vm;
    await sellerCard.bumpSellerViews(link);
    return sellerPage(reply, vm);
  });
  // Approve or decline one showing. The per-address limiter, then a well-formed token (no window opens for a random one),
  // then the per-token limiter, then a live card.
  app.post('/share/showing/:token/showing/:id', async (req, reply) => {
    if (await slow(req, reply, 'pm-seller-post', 300)) return reply;
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return gone(req, reply);
    const rl = sellerRate(token);
    if (!rl.ok) return reply.code(429).header('Retry-After', String(rl.resetSec)).send({ error: 'rate_limited', message: 'Too many answers in a minute. Wait a moment and try again.' });
    const link = await sellerCard.readSellerLink(token);
    if (!link) return gone(req, reply);
    const b = req.body || {};
    try {
      const out = await sellerCard.decideFromSellerCard(link, req.params.id, { decision: b.decision, note: b.note });
      headers(reply);
      if (wantsJson(req)) return out;
      return reply.redirect(`/share/showing/${token}?saved=${out.status}`, 303);
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      if (wantsJson(req)) return { error: e.message };
      headers(reply);
      return sellerPage(reply, await sellerCard.sellerView(link, { error: e.message }));
    }
  });
}
