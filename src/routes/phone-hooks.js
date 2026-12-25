// Public carrier webhooks for the Phone System (lane 16): POST /hooks/phone/<number token>/<kind>. The work, the signature check
// and the TwiML are in src/crm/phone/webhooks.js. Rate limited per number and per address; 64 KB body cap.
import { consumeRateLimit } from '../security.js';
import { handle, KINDS, TOKEN, MAX_BODY } from '../crm/phone/webhooks.js';

export default async function phoneHookRoutes(app) {
  app.post('/hooks/phone/:token/:kind', { bodyLimit: MAX_BODY }, async (req, reply) => {
    const token = String(req.params.token || ''); const kind = String(req.params.kind || '');
    if (!TOKEN.test(token) || !KINDS.includes(kind)) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`hook-phone:${token}`, { limit: 600, seconds: 60 }) || !await consumeRateLimit(`hook-phone-ip:${req.ip}`, { limit: 1200, seconds: 60 })) {
      return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    }
    const signature = String(req.headers['x-twilio-signature'] || '');
    const params = req.body && typeof req.body === 'object' ? Object.fromEntries(Object.entries(req.body).filter(([k, v]) => k !== '_csrf' && typeof v === 'string')) : {};
    const r = await handle(kind, token, { rawUrl: req.raw.url, params, query: req.query || {}, signature });
    if (r.error) req.log.error({ err: r.error }, 'phone webhook failed');
    if (r.xml !== undefined) return reply.code(r.status).type('text/xml; charset=utf-8').send(r.xml);
    return reply.code(r.status).send(r.json || { ok: true });
  });
}
