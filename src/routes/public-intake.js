// Public lead intake. POST /api/public/intake
// The WordPress relay signs the raw body. This route keeps those bytes for the HMAC check.
// No session and no CSRF cookie: src/security.js treats the path as public. The HMAC is the credential.
// Logs are one JSON line with a site and an error class. They are not written to a file. Keep them 90 days.
import { receive, publicError, MAX_BODY_BYTES } from '../crm/public-intake.js';

export default async function publicIntakeRoutes(app) {
  await app.register(async (scoped) => {
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_BODY_BYTES }, (_req, body, done) => done(null, body));
    scoped.setErrorHandler((err, req, reply) => {
      const mapped = publicError(err);
      if (mapped.status === 500) req.log.info({ msg: 'intake_unhandled', error: 'server' });
      return reply.code(mapped.status).send(mapped.body);
    });
    scoped.post('/api/public/intake', { bodyLimit: MAX_BODY_BYTES }, async (req, reply) => {
      try {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const result = await receive(raw, req.headers, { log: (row) => req.log.info(row) });
        if (result.status === 429) reply.header('Retry-After', '60');
        return reply.code(result.status).send(result.body);
      } catch (err) {
        req.log.info({ msg: 'intake_unhandled', error: 'server' });
        const mapped = publicError(err);
        return reply.code(mapped.status).send(mapped.body);
      }
    });
  });
}
