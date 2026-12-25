// Public Shopify webhook (W4.1, GHL-496): POST /hooks/shopify/<32 hex token>. No session and no CSRF (security.js allow-lists the path
// with the other inbound hooks); the token names the project and the X-Shopify-Hmac-Sha256 check in src/crm/shopify.js (HMAC of the
// RAW body with the store's signing secret) is the credential. Shopify signs the raw bytes, so this plugin keeps them.
// Off unless the operator sets CRM_SHOPIFY_ENABLED=1 (the handler answers 404 before reading anything else).
import { consumeRateLimit } from '../security.js';
import { config } from '../config.js';
import { receive, MAX_BODY, TOKEN } from '../crm/shopify.js';

export default async function shopifyHookRoutes(app) {
  await app.register(async (scoped) => {
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_BODY }, (_req, body, done) => done(null, body));
    scoped.post('/hooks/shopify/:token', { bodyLimit: MAX_BODY }, async (req, reply) => {
      if (!config.crm?.shopifyEnabled) return reply.code(404).send({ error: 'not_found' });
      const token = String(req.params.token || '');
      if (!TOKEN.test(token)) return reply.code(404).send({ error: 'not_found' });
      if (!await consumeRateLimit(`hook-shopify:${token}`, { limit: 300, seconds: 60 }) || !await consumeRateLimit(`hook-shopify-ip:${req.ip}`, { limit: 600, seconds: 60 })) {
        return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
      }
      try {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const r = await receive(token, raw, req.headers);
        return reply.code(r.status).send(r.body);
      } catch (error) {
        if (error.crm) return reply.code(error.statusCode || 400).send({ error: error.message });
        req.log.error({ err: error }, 'shopify webhook failed');
        return reply.code(500).send({ error: 'Could not record this request. Try again.' });
      }
    });
  });
}
