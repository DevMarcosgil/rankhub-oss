// GoHighLevel parity W9.3 (GHL-750): the public pool-number script and its visit endpoint. Both are public (security.js allows exactly
// these two paths, and only when CRM_PHONE_DNI=1): /dni/<32 hex key>.js and POST /dni/<32 hex key>/visit. The key is the credential;
// it is looked up by its hash in src/crm/phone/dni.js. Flag off: the routes answer as unknown routes. Visits are rate limited per
// address and per key. The POST is sent as text/plain so a browser makes no preflight; the answer carries no visitor data.
import { config } from '../config.js';
import { consumeRateLimit } from '../security.js';
import * as DNI from '../crm/phone/dni.js';

const tooMany = (reply) => reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });

export default async function phoneDniRoutes(app) {
  app.get('/dni/:file', async (req, reply) => {
    if (!config.crm?.phoneDni) return reply.callNotFound();
    const m = /^([a-f0-9]{32})\.js$/.exec(String(req.params.file || ''));
    if (!m) return reply.callNotFound();
    if (!await consumeRateLimit(`dni-js-ip:${req.ip}`, { limit: 300, seconds: 900 })) return tooMany(reply);
    // The same script for every key, known or not.
    return reply.header('Cache-Control', 'public, max-age=300').header('X-Content-Type-Options', 'nosniff').type('application/javascript; charset=utf-8').send(DNI.SNIPPET_JS);
  });

  app.post('/dni/:key/visit', { bodyLimit: 2048 }, async (req, reply) => {
    if (!config.crm?.phoneDni) return reply.callNotFound();
    const key = String(req.params.key || '');
    reply.header('Access-Control-Allow-Origin', '*').header('Cache-Control', 'no-store');
    if (!await DNI.allowAddress(req.ip)) return tooMany(reply); // every request counts against its address, known key or not
    let input = {};
    try { input = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {}); } catch { input = {}; }
    if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
    try {
      const r = await DNI.visit(key, input);
      return reply.code(r.status).send(r.body);
    } catch (error) {
      req.log.error({ err: error }, 'pool number visit failed');
      return reply.code(200).send({ number: null });
    }
  });
}
