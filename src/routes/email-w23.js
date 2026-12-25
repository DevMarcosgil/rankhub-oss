// Public routes for W2.3 (GHL parity), no session:
//   POST /hooks/email/<token>   a provider's signed event (Mailgun). The workspace comes from the provider config the token names; an unsigned or
//                               badly signed call is refused with 401 and changes nothing. 64 KB body cap, rate limited per token and per address.
//   GET/POST /vs/<token>        the link in the sender-verification email. GET shows a button (a link scanner must not confirm anything), POST confirms.
//   GET/POST /prefs/<id.sig>    the contact's own topic preferences page, from a signed per-message link.
import { consumeRateLimit } from '../security.js';
import { receiveProviderEvent, confirmSender, prefPage, savePrefs } from '../crm/email-w23.js';

export default async function emailW23Routes(app) {
  app.post('/hooks/email/:token', { bodyLimit: 65536 }, async (req, reply) => {
    const token = String(req.params.token || '');
    if (!/^[a-f0-9]{32}$/.test(token)) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`hook-email:${token}`, { limit: 600, seconds: 60 }) || !await consumeRateLimit(`hook-email-ip:${req.ip}`, { limit: 1200, seconds: 60 })) {
      return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    }
    try {
      const r = await receiveProviderEvent(token, req.body);
      return reply.code(r.status).send(r.body);
    } catch (error) {
      req.log.error({ err: error }, 'provider email event failed');
      return reply.code(500).send({ error: 'Could not record this event. Try again.' });
    }
  });

  const verifyPage = (reply, extra) => reply.view('public/sender-verify.ejs', { title: 'Confirm sending address', ok: false, done: false, token: '', address: '', reason: '', ...extra }, { layout: 'layout-public.ejs' });
  app.get('/vs/:token', async (req, reply) => {
    // Looking is read only: the address is confirmed by the button, never by the visit.
    return verifyPage(reply, { token: req.params.token, ok: true });
  });
  app.post('/vs/:token', async (req, reply) => {
    if (!await consumeRateLimit(`vs:${req.ip}`, { limit: 20, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const r = await confirmSender(req.params.token);
    if (!r.ok) { reply.code(r.reason === 'expired' ? 410 : 404); return verifyPage(reply, { reason: r.reason }); }
    return verifyPage(reply, { ok: true, done: true, address: r.address });
  });

  const prefsView = (reply, extra) => reply.view('public/prefs.ejs', { title: 'Email preferences', valid: true, saved: false, token: '', topics: [], ...extra }, { layout: 'layout-public.ejs' });
  app.get('/prefs/:token', async (req, reply) => {
    const p = await prefPage(req.params.token);
    if (!p.valid) { reply.code(404); return prefsView(reply, { valid: false }); }
    return prefsView(reply, { token: req.params.token, topics: p.topics });
  });
  app.post('/prefs/:token', async (req, reply) => {
    if (!await consumeRateLimit(`prefs:${req.ip}`, { limit: 30, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const out = await savePrefs(req.params.token, req.body?.keep ?? req.body?.['keep[]'] ?? []);
    if (!out) { reply.code(404); return prefsView(reply, { valid: false }); }
    const p = await prefPage(req.params.token);
    return prefsView(reply, { token: req.params.token, topics: p.topics, saved: true });
  });
}
