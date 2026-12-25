// Trigger links (GHL lane batch B6): /l/<code>[?k=<contact key>] counts the click, may tag the contact and fire the
// "Trigger Link Clicked" workflow trigger, then redirects to the saved destination. Unknown links answer 404.
import { clickLink } from '../crm/sites.js';
import { consumeRateLimit } from '../security.js';

export default async function linkRoutes(app) {
  app.get('/l/:code', async (req, reply) => {
    if (!await consumeRateLimit(`link:${req.ip}`, { limit: 300, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const target = await clickLink(String(req.params.code), String(req.query.k || ''), `${req.ip}|${req.headers['user-agent'] || ''}`, String(req.headers['user-agent'] || ''));
    if (!target) return reply.code(404).type('text/plain').send('This link is not available.');
    return reply.redirect(target, 302);
  });
}
