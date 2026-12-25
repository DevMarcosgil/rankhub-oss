// Public sub-bid portal (migration 246, src/field/sub-bids.js): /share/bid/<token>, no login. The token is the credential and only its
// SHA-256 is stored. A sub sees its own package and its own bid, never another sub, a street address or a customer name.
//   GET  /share/bid/:token              the scope, files, and the intent/bid forms (JSON on ?format=json)
//   POST /share/bid/:token/respond      intent=will_bid | declined (+ reason)
//   POST /share/bid/:token/bid          base_bid, lead_time_days, note, inc_<id>, alt_<id>, altp_<id>
//   GET  /share/bid/:token/photo/:id    a listed photo thumb (EXIF stripped)   GET /share/bid/:token/doc/:id  a listed document
import { consumeRateLimit, wantsJson } from '../security.js';
import { readInvite, portalView, touchInvite, respond, submitBid, portalPhoto, portalDocument } from '../field/sub-bids.js';
import { moneyText } from '../field/sub-bids-core.js';

const NOSTORE = { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' };
const view = (reply, vm) => reply.view('public/sub-bid.ejs', { title: vm.pkg ? vm.pkg.title : 'Not available', ...vm }, { layout: 'layout-public.ejs' });
const DONE = { respond: 'Thanks. We have your answer.', bid: 'Thanks. Your bid was sent. You can send a new one any time before bids close.' };

export default async function fieldSubBidPages(app) {
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).headers(NOSTORE).send({ error: 'rate_limited', message: 'Too many requests. Try again in a few minutes.' });
    return true;
  };
  const gone = (req, reply) => {
    reply.code(404).headers(NOSTORE);
    if (wantsJson(req)) return { error: 'not_found', message: 'This link is not available.' };
    return view(reply, { pkg: null, missing: true, notice: '', error: '', token: '', money: moneyText });
  };
  const page = async (req, reply, inv, { notice = '', error = '', status = 200 } = {}) => {
    const vm = await portalView(inv);
    if (!vm) return gone(req, reply);
    reply.code(status).headers(NOSTORE);
    if (wantsJson(req)) return { ...vm, notice, error };
    return view(reply, { ...vm, notice, error, token: req.params.token, missing: false, money: moneyText });
  };

  app.get('/share/bid/:token', async (req, reply) => {
    if (await limited(req, reply, 'sub-bid', 300)) return reply;
    const inv = await readInvite(req.params.token);
    if (!inv) return gone(req, reply);
    if (!wantsJson(req)) await touchInvite(inv);
    return page(req, reply, inv, { notice: DONE[String(req.query?.done || '')] || '' });
  });

  const post = (name, fn) => app.post(`/share/bid/:token/${name}`, async (req, reply) => {
    if (await limited(req, reply, 'sub-bid-post', 60)) return reply;
    const inv = await readInvite(req.params.token);
    if (!inv) return gone(req, reply);
    try {
      await fn(inv, req.body || {});
    } catch (e) {
      if (!e.crm) throw e;
      return page(req, reply, inv, { error: e.message, status: e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 400 });
    }
    if (wantsJson(req)) return { ok: true, message: DONE[name === 'bid' ? 'bid' : 'respond'] };
    return reply.headers(NOSTORE).redirect(`/share/bid/${req.params.token}?done=${name === 'bid' ? 'bid' : 'respond'}`, 303);
  });
  post('respond', (inv, b) => respond(inv, b));
  post('bid', (inv, b) => submitBid(inv, b));

  app.get('/share/bid/:token/photo/:id', async (req, reply) => {
    if (await limited(req, reply, 'sub-bid-file', 1500)) return reply;
    const t = await portalPhoto(await readInvite(req.params.token), req.params.id);
    if (!t) return reply.code(404).send({ error: 'not_found' });
    return reply.type(t.mime).headers({ ...NOSTORE, 'Cache-Control': 'private, max-age=60', 'X-Content-Type-Options': 'nosniff' }).send(t.buffer);
  });
  app.get('/share/bid/:token/doc/:id', async (req, reply) => {
    if (await limited(req, reply, 'sub-bid-file', 1500)) return reply;
    const d = await portalDocument(await readInvite(req.params.token), req.params.id);
    if (!d) return reply.code(404).send({ error: 'not_found' });
    const name = String(d.doc.name || 'document').replace(/[^A-Za-z0-9._ -]+/g, '_').slice(0, 120) || 'document';
    return reply.headers({ ...NOSTORE, 'Content-Disposition': `attachment; filename="${name}"`, 'Content-Security-Policy': "sandbox; default-src 'none'", 'X-Content-Type-Options': 'nosniff' }).type('application/octet-stream').send(d.bytes);
  });
}
