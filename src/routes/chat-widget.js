// Public website chat (GHL parity lane 2, GHL-033/034): /wc/<widget token>/widget.js (the script), /messages (a visitor
// sends), /poll (the widget asks for new lines). No session and no CSRF: security.js allow-lists exactly these three
// paths, the widget token is the key, and a visitor holds a separate secret that only travels in POST bodies.
// Everything a stranger can send is validated in src/crm/chat-rules.js. Limits: 8 KB body, per visitor-IP, per widget
// and per new-visitor rate limits, an optional list of sites allowed to embed the widget, a honeypot field.
import { consumeRateLimit } from '../security.js';
import { receiveVisitorMessage, pollVisitor, widgetByToken, recordWidgetEvent, widgetFieldDefs, receiveVisitorFile, routesFor, parsePages } from '../crm/chat-widget.js';
import { CHAT_FILE_MAX_BYTES } from '../crm/email-rules-w22.js';
import { config } from '../config.js';
import { parseSettings } from '../crm/chat-rules-w21.js';
import { widgetScript } from '../crm/chat-widget-script.js';
import { MAX_BODY_BYTES, TOKEN_RE, originAllowed, parseExtra } from '../crm/chat-rules.js';

const tooMany = (reply) => reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited', message: 'Too many messages. Please wait a minute.' });

// CORS for the embedding page. Reflect the Origin only when this widget accepts it (an empty list accepts any site).
function cors(reply, widget, origin) {
  if (origin && originAllowed(widget?.allowed_origins, origin)) reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin');
  return reply;
}

export default async function chatWidgetRoutes(app) {
  app.get('/wc/:token/widget.js', async (req, reply) => {
    if (!await consumeRateLimit(`wc-js:${req.ip}`, { limit: 300, seconds: 900 })) return tooMany(reply);
    const w = await widgetByToken(String(req.params.token || ''));
    if (!w) return reply.code(404).type('application/javascript; charset=utf-8').send('/* chat widget not found */');
    return reply.header('Cache-Control', 'public, max-age=60').header('X-Content-Type-Options', 'nosniff').type('application/javascript; charset=utf-8')
      .send(widgetScript({ token: w.token, greeting: w.greeting, color: w.color, mode: w.mode, position: w.position, label: w.label, ...parseExtra(w.extra), ...parseSettings(w.extra), fields: await widgetFieldDefs(w), inline: req.query?.inline === '1', pages: parsePages(w.extra), routes: await routesFor(w), files: true, voice: !!config.crm?.chatWidgetVoice }));
  });

  app.options('/wc/:token/:op', async (req, reply) => {
    const w = TOKEN_RE.test(String(req.params.token || '')) ? await widgetByToken(req.params.token) : null;
    cors(reply, w, req.headers.origin);
    return reply.code(204).header('Access-Control-Allow-Methods', 'POST, OPTIONS').header('Access-Control-Allow-Headers', 'Content-Type, X-RH-Visitor').header('Access-Control-Max-Age', '600').send();
  });

  async function handle(req, reply, op) {
    let surge = false;
    const token = String(req.params.token || '');
    if (!TOKEN_RE.test(token)) return reply.code(404).send({ error: 'not_found' });
    const origin = req.headers.origin;
    const w = await widgetByToken(token);
    cors(reply, w, origin);
    if (op === 'messages') {
      // Per IP and per widget. A slower per-IP cap on new visitors (each makes a contact) lives in receiveVisitorMessage.
      if (!await consumeRateLimit(`wc-msg-ip:${req.ip}`, { limit: 20, seconds: 60 })) return tooMany(reply);
      // W2.1 D-A2-077: a widget past its hourly cap is a surge, not an attack from one address: the message is held for review.
      if (w && !await consumeRateLimit(`wc-msg-widget:${w.id}`, { limit: 600, seconds: 3600 })) surge = true;
    } else if (op === 'event') {
      if (!await consumeRateLimit(`wc-event-ip:${req.ip}`, { limit: 60, seconds: 60 })) return tooMany(reply);
    } else if (!await consumeRateLimit(`wc-poll-ip:${req.ip}`, { limit: 120, seconds: 60 })) return tooMany(reply);
    try {
      const r = op === 'messages' ? await receiveVisitorMessage(token, origin, req.body, { ip: req.ip, surge }) : op === 'event' ? await recordWidgetEvent(token, origin, req.body?.kind) : await pollVisitor(token, origin, req.body);
      if (r.status === 429) reply.header('Retry-After', '60');
      return reply.code(r.status).send(r.body);
    } catch (error) {
      if (error.crm) return reply.code(error.statusCode || 400).send({ error: error.message });
      req.log.error({ err: error }, 'website chat failed');
      return reply.code(500).send({ error: 'Could not send this message. Try again.' });
    }
  }
  app.post('/wc/:token/messages', { bodyLimit: MAX_BODY_BYTES }, (req, reply) => handle(req, reply, 'messages'));
  app.post('/wc/:token/poll', { bodyLimit: MAX_BODY_BYTES }, (req, reply) => handle(req, reply, 'poll'));
  app.post('/wc/:token/event', { bodyLimit: 512 }, (req, reply) => handle(req, reply, 'event'));

  // W2.2 D-A2-078: one file or voice note, raw bytes. The raw-bytes parser lives in its own scope so the routes above keep JSON-only parsing.
  await app.register(async (scope) => {
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: CHAT_FILE_MAX_BYTES + 1024 }, (_req, body, done) => done(null, body));
    scope.post('/wc/:token/file', { bodyLimit: CHAT_FILE_MAX_BYTES + 1024 }, async (req, reply) => {
      const token = String(req.params.token || '');
      if (!TOKEN_RE.test(token)) return reply.code(404).send({ error: 'not_found' });
      const origin = req.headers.origin;
      cors(reply, await widgetByToken(token), origin);
      if (!await consumeRateLimit(`wc-file-ip:${req.ip}`, { limit: 10, seconds: 60 })) return tooMany(reply);
      try {
        const r = await receiveVisitorFile(token, origin, { visitor: String(req.headers['x-rh-visitor'] || ''), name: String(req.query?.name || ''), contentType: String(req.headers['content-type'] || ''), buffer: Buffer.isBuffer(req.body) ? req.body : null }, { ip: req.ip });
        if (r.status === 429) reply.header('Retry-After', '60');
        return reply.code(r.status).send(r.body);
      } catch (error) {
        if (error.crm) return reply.code(error.statusCode || 400).send({ error: error.message });
        req.log.error({ err: error }, 'website chat file failed');
        return reply.code(500).send({ error: 'Could not send this file. Try again.' });
      }
    });
  });
}
