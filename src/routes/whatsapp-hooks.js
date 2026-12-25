// Public Meta WhatsApp webhooks (2026-10-31): GET/POST /hooks/whatsapp/<32 hex token>. No session and no CSRF (security.js
// allow-lists the path with the other inbound hooks); the token names the project and the X-Hub-Signature-256 check in
// src/crm/whatsapp.js (sha256 HMAC of the raw body with the project's app secret) is the credential. Same shape as
// src/routes/social-hooks.js: the JSON parser keeps the raw bytes because Meta signs the raw body.
import { consumeRateLimit } from '../security.js';
import { handshake, receive, MAX_BODY, TOKEN } from '../crm/whatsapp.js';

export default async function whatsappHookRoutes(app) {
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_BODY }, (_req, body, done) => done(null, body));

  app.get('/hooks/whatsapp/:token', async (req, reply) => {
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return reply.code(404).send({ error: 'not_found' });
    const r = await handshake(token, req.query || {});
    return reply.code(r.status).type('text/plain').send(r.body);
  });

  app.post('/hooks/whatsapp/:token', { bodyLimit: MAX_BODY }, async (req, reply) => {
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`hook-wa:${token}`, { limit: 600, seconds: 60 }) || !await consumeRateLimit(`hook-wa-ip:${req.ip}`, { limit: 1200, seconds: 60 })) {
      return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    }
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
      const r = await receive(token, raw, req.headers['x-hub-signature-256']);
      return reply.code(r.status).send(r.body);
    } catch (error) {
      if (error.crm) return reply.code(error.statusCode || 400).send({ error: error.message });
      req.log.error({ err: error }, 'whatsapp webhook failed');
      return reply.code(500).send({ error: 'Could not record this request. Try again.' });
    }
  });
}
