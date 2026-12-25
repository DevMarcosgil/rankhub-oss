// Public inbound webhook (JobNimbus batch 4, JN-223): POST /hooks/in/<token>. No session and no CSRF (security.js
// allow-lists the path like /f and /b); the 32-hex token is the credential. 64 KB body cap, rate-limited per hook and
// per IP. The work is in src/crm/inbound-hooks.js.
import { consumeRateLimit } from '../security.js';
import { receive, MAX_BODY } from '../crm/inbound-hooks.js';
import { receiveAppHook, HOOK_TOKEN as APP_TOKEN, MAX_BODY as APP_MAX_BODY } from '../crm/app-connectors-r4.js'; // Batch R4 D-A3-072..089

export default async function hookRoutes(app) {
  app.post('/hooks/in/:token', { bodyLimit: MAX_BODY }, async (req, reply) => {
    const token = String(req.params.token || '');
    if (!/^[a-f0-9]{32}$/.test(token)) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`hook-in:${token}`, { limit: 120, seconds: 60 }) || !await consumeRateLimit(`hook-in-ip:${req.ip}`, { limit: 300, seconds: 60 })) {
      return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    }
    try {
      const r = await receive(token, req.body);
      return reply.code(r.status).send(r.body);
    } catch (error) {
      if (error.crm) return reply.code(error.statusCode || 400).send({ error: error.message });
      req.log.error({ err: error }, 'inbound webhook failed');
      return reply.code(500).send({ error: 'Could not record this request. Try again.' });
    }
  });
  // Batch R4: an outside app's webhook (Calendly, Asana, HubSpot, ...). 404 while CRM_APP_CONNECTORS is off or the app is
  // disconnected; the token is the credential. Handshakes (Asana X-Hook-Secret, monday challenge) are answered here.
  app.post('/hooks/apps/:token', { bodyLimit: APP_MAX_BODY }, async (req, reply) => {
    const token = String(req.params.token || '');
    if (!APP_TOKEN.test(token)) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`hook-app:${token}`, { limit: 120, seconds: 60 }) || !await consumeRateLimit(`hook-app-ip:${req.ip}`, { limit: 300, seconds: 60 })) {
      return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    }
    try {
      const r = await receiveAppHook(token, req.body, req.headers);
      for (const [k, v] of Object.entries(r.headers || {})) reply.header(k, v);
      return reply.code(r.status).send(r.body);
    } catch (error) {
      if (error.crm) return reply.code(error.statusCode || 400).send({ error: error.message });
      req.log.error({ err: error }, 'app hook failed');
      return reply.code(500).send({ error: 'Could not record this request. Try again.' });
    }
  });
}
