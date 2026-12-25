// Read-only calendar feed (JobNimbus batch 2, migration 105): /ics/<token>.ics for Google Calendar, Outlook and
// iPhone Calendar subscriptions. The token is the only credential (32 hex characters, revocable on /field/calendar);
// a revoked or unknown token is a plain 404. Rate limited per IP. Nothing is written except last_used_at.
import { feedForToken } from '../field/calendar.js';
import { consumeRateLimit } from '../security.js';

export default async function icsRoutes(app) {
  app.get('/ics/:file', async (req, reply) => {
    const m = /^([a-f0-9]{32})\.ics$/.exec(String(req.params.file || ''));
    if (!m) return reply.code(404).send('Not found');
    if (!(await consumeRateLimit(`ics:${req.ip}`, { limit: 120, seconds: 900 }))) return reply.code(429).header('Retry-After', '900').send('Too many requests');
    const body = await feedForToken(m[1]);
    if (!body) return reply.code(404).send('Not found');
    return reply.header('Content-Type', 'text/calendar; charset=utf-8').header('Cache-Control', 'private, max-age=300').send(body);
  });
}
