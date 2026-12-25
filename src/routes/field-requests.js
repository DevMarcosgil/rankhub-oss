// GHL parity lane B (D-A2-048, D-A2-135): the public request page /jr/<token>. Registered by src/app.js only with
// CRM_FIELD_REQUESTS=1 and CRM_FIELD_REQUEST_PAGE=1, and each handler checks both flags again. The business behind a token is
// resolved on the server only; a page that is off, or a token that does not exist, is the same 404. Rate limited per address and
// page; a honeypot field takes bots' posts without storing them; request_key makes a double submit store one request. The page
// shows the owner's own words, the form and, after sending, the owner's thank-you text. Nothing is emailed or texted to the visitor.
import crypto from 'node:crypto';
import * as reqs from '../field/requests.js';
import { accentStyle } from '../field/request-rules.js';
import { consumeRateLimit, wantsJson } from '../security.js';

const PROJECT_PER_HOUR = 60;

export default async function fieldRequestRoutes(app) {
  const view = (reply, data) => {
    const page = data.page || null;
    const accent = page ? accentStyle(page.accent) : '';
    reply.header('X-Frame-Options', 'SAMEORIGIN').header('Referrer-Policy', 'same-origin');
    return reply.view('public/job-request.ejs', { title: page?.heading || 'Request unavailable', page, error: null, done: null, values: {}, requestKey: crypto.randomUUID(), brandStyle: accent ? `:root{${accent}}` : '', customerDoc: true, ...data }, { layout: 'layout-public.ejs' });
  };
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    return true;
  };
  const missing = (req, reply) => { reply.code(404); return wantsJson(req) ? { error: 'This request page is not available' } : view(reply, { page: null }); };

  app.get('/jr/:token', async (req, reply) => {
    const page = await reqs.publicPage(req.params.token);
    if (!page) return missing(req, reply);
    if (await limited(req, reply, `job-request-view:${page.project_id}`, 120)) return reply;
    if (wantsJson(req)) return { heading: page.heading, intro: page.intro, services: page.services, sections: page.sections, button_text: page.button_text };
    return view(reply, { page });
  });

  app.post('/jr/:token', async (req, reply) => {
    const page = await reqs.publicPage(req.params.token);
    const json = wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');
    if (!page) return missing(req, reply);
    if (await limited(req, reply, `job-request-send:${page.project_id}`, 10)) return reply;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    if (b.website) return json ? { received: true } : view(reply, { page, done: { honeypot: true } }); // bots: accept, store nothing
    // An IP-independent cap per project: a bot that rotates addresses and request keys cannot fill the queue or flood the team in an hour.
    if (!(await consumeRateLimit(`job-request-all:${page.project_id}`, { limit: PROJECT_PER_HOUR, seconds: 3600 }))) return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'We are getting a lot of requests right now. Please try again later or call us.' });
    const values = { name: b.name, email: b.email, phone: b.phone, address: b.address, service: b.service, details: b.details, preferred_times: b.preferred_times };
    try {
      const out = await reqs.submitPublic(page, { ...values, request_key: b.request_key });
      return json ? { received: true, id: out.id } : view(reply, { page, done: { id: out.id } });
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'public job request failed'); return reply.code(500).send({ error: 'server_error', message: 'Your request could not be saved. Please try again.' }); }
      reply.code(e.statusCode || 400);
      if (json) return { error: e.message };
      return view(reply, { page, error: e.message, values, requestKey: typeof b.request_key === 'string' && /^[0-9a-f-]{36}$/i.test(b.request_key) ? b.request_key : crypto.randomUUID() });
    }
  });
}
