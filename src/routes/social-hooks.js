// Public network webhooks (GHL parity wave 2, lane 13): GET/POST /hooks/social/<token>. No session and no CSRF
// (security.js allow-lists the path with the inbound hooks); the 32-hex token plus the signature or key checked in
// src/social/hooks.js are the credential. The JSON parser here keeps the raw bytes because Meta signs the raw body.
import { consumeRateLimit } from '../security.js';
import { metaHandshake, receive, MAX_BODY, TOKEN } from '../social/hooks.js';

export default async function socialHookRoutes(app) {
  // This plugin is encapsulated: the raw-buffer parser replaces the JSON parser for these two routes only.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_BODY }, (_req, body, done) => done(null, body));

  app.get('/hooks/social/:token', async (req, reply) => {
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return reply.code(404).send({ error: 'not_found' });
    const r = await metaHandshake(token, req.query || {});
    return reply.code(r.status).type('text/plain').send(r.body);
  });

  app.post('/hooks/social/:token', { bodyLimit: MAX_BODY }, async (req, reply) => {
    const token = String(req.params.token || '');
    if (!TOKEN.test(token)) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`hook-social:${token}`, { limit: 240, seconds: 60 }) || !await consumeRateLimit(`hook-social-ip:${req.ip}`, { limit: 600, seconds: 60 })) {
      return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    }
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));
      const r = await receive(token, raw, req.headers['x-hub-signature-256']);
      return reply.code(r.status).send(r.body);
    } catch (error) {
      if (error.crm) return reply.code(error.statusCode || 400).send({ error: error.message });
      req.log.error({ err: error }, 'social webhook failed');
      return reply.code(500).send({ error: 'Could not record this request. Try again.' });
    }
  });
}
