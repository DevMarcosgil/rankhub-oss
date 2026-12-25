// Lane L (CRM_QR_CARD_PAGE, D-A4-088): the public business card page /card/<32 hex token> and its save-contact file /card/<token>/contact.vcf.
// Registered only when the flag is on (src/app.js); src/security.js lets the two paths through without a session only then. The token is the
// key: a wrong token and a switched-off card get the same 404 page. Plain HTML with no script, no cookie, nothing collected.
import { consumeRateLimit } from '../security.js';
import { vcardText } from '../sites/blocks.js';
import * as cards from '../crm/card-pages.js';

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const tel = (p) => String(p).replace(/[^0-9+]/g, '');
const HEAD = '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">';

export function cardHtml(c) {
  const btn = (href, text) => `<a class="btn" href="${esc(href)}">${esc(text)}</a>`;
  const buttons = [
    c.phone ? btn(`tel:${tel(c.phone)}`, `Call ${c.phone}`) : '', c.email ? btn(`mailto:${c.email}`, 'Email') : '', c.website ? btn(c.website, 'Website') : '',
    c.form_path ? btn(c.form_path, 'Contact me') : '', btn(`/card/${c.token}/contact.vcf`, 'Save my contact'),
    ...c.links.map((l) => btn(l.url, l.label)),
  ].join('');
  const hours = c.hours.length ? `<h2>Hours</h2><table>${c.hours.map((h) => `<tr><th>${esc(h.day)}</th><td>${esc(h.text)}</td></tr>`).join('')}</table>` : '';
  return `<!doctype html><html lang="en"><head>${HEAD}<title>${esc(c.name)}${c.business ? ` - ${esc(c.business)}` : ''}</title>
<style>body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1b1f24;background:#f4f6f8}main{max-width:480px;margin:0 auto;padding:20px 16px}
.card{background:#fff;border-radius:12px;padding:20px;box-shadow:0 1px 4px rgba(0,0,0,.12)}h1{margin:0;font-size:1.5rem}.sub{color:#4a5560;margin:2px 0 12px}
.btn{display:block;text-align:center;padding:12px 14px;margin:8px 0;border-radius:8px;background:#1f5fbf;color:#fff;text-decoration:none;font-weight:600;min-height:24px}
h2{font-size:1.05rem;margin:18px 0 6px}table{border-collapse:collapse;width:100%}th{text-align:left;width:4em;font-weight:600;padding:3px 0}td{padding:3px 0}</style></head>
<body><main><div class="card"><h1>${esc(c.name)}</h1><p class="sub">${esc([c.title, c.business].filter(Boolean).join(', '))}</p>${c.intro ? `<p>${esc(c.intro)}</p>` : ''}${buttons}${hours}</div></main></body></html>`;
}
const gone = (reply) => reply.code(404).type('text/html; charset=utf-8').header('X-Robots-Tag', 'noindex').send(`<!doctype html><html lang="en"><head>${HEAD}<title>Card not available</title></head><body><main style="font-family:system-ui;max-width:480px;margin:0 auto;padding:16px"><h1>Card not available</h1><p>This card is not available. The address may be wrong or the card may have been turned off.</p></main></body></html>`);

export default async function cardPageRoutes(app) {
  const limited = async (req, reply, key) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit: 120, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').type('text/plain').send('Too many requests. Try again later.');
    return true;
  };
  app.get('/card/:token', async (req, reply) => {
    if (await limited(req, reply, 'card-view')) return reply;
    const c = await cards.publicCard(req.params.token);
    if (!c) return gone(reply);
    return reply.type('text/html; charset=utf-8').header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; form-action 'none'; frame-ancestors 'none'").send(cardHtml(c));
  });
  app.get('/card/:token/contact.vcf', async (req, reply) => {
    if (await limited(req, reply, 'card-vcf')) return reply;
    const c = await cards.publicCard(req.params.token);
    if (!c) return gone(reply);
    const text = vcardText({ name: c.name, phone: c.phone, email: c.email, org: c.business, url: c.website });
    return reply.type('text/vcard; charset=utf-8').header('Content-Disposition', 'attachment; filename="contact.vcf"').header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'no-store').send(text);
  });
}
