// Public review widget (GHL lane batch B7 + lane 5): /w/<token>.json for a site to render, /w/<token> as a small page that
// can be embedded in an iframe. Shows only reviews the owner left visible, at or above the minimum rating, never spam.
// Layouts: list, grid, carousel (CSS scroll-snap, no script), badge (average + count). ?layout=&source=&max=&min= narrow it.
import { widget, widgetByToken } from '../crm/reputation.js';
import { consumeRateLimit } from '../security.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const stars = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
const CSS = 'body{font:14px/1.45 system-ui,sans-serif;margin:0;padding:8px;color:#222}ul{list-style:none;margin:0;padding:0}li{border-bottom:1px solid #eee;padding:8px 0}strong{color:#c58b00}p{margin:4px 0 0}'
  + '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}.grid li{border:1px solid #eee;border-radius:8px;padding:12px}'
  + '.carousel{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory}.carousel li{flex:0 0 min(300px,85%);scroll-snap-align:start;border:1px solid #eee;border-radius:8px;padding:12px}'
  + '.badge{text-align:center;padding:16px}.badge .avg{font-size:32px;font-weight:700}'
  + '.wall{columns:240px;column-gap:12px}.wall li{break-inside:avoid;border:1px solid #eee;border-radius:8px;padding:12px;margin-bottom:12px}.sum{padding:12px 0;border-bottom:1px solid #eee}';
export function renderWidget(data) {
  const sum = data.summary || { count: 0, average: null };
  if (data.layout === 'badge') {
    return `<div class="badge"><div class="avg">${sum.average == null ? '—' : esc(sum.average.toFixed(1))}</div><div><strong>${sum.average == null ? '' : esc(stars(Math.round(sum.average)))}</strong></div><div>${esc(sum.count)} review${sum.count === 1 ? '' : 's'}</div></div>`;
  }
  if (data.layout === 'summary') {
    const avg = sum.average == null ? '' : `<strong>${esc(stars(Math.round(sum.average)))}</strong> ${esc(sum.average.toFixed(1))} from ${esc(sum.count)} review${sum.count === 1 ? '' : 's'}`;
    return `<div class="sum"><div>${avg}</div>${data.ai_summary ? `<p>${esc(data.ai_summary)}</p>` : ''}</div>`;
  }
  const items = data.reviews.map((r) => `<li><strong>${esc(stars(r.rating))}</strong> ${esc(r.author)} <small>${esc(r.date)}</small><p>${esc(r.body)}</p></li>`).join('');
  return `<ul class="${['grid', 'carousel', 'wall'].includes(data.layout) ? data.layout : 'list'}">${items || '<li>No reviews yet.</li>'}</ul>`;
}
export default async function widgetRoutes(app) {
  app.get('/w/:token', async (req, reply) => {
    if (!await consumeRateLimit(`widget:${req.ip}`, { limit: 300, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const raw = String(req.params.token); const json = raw.endsWith('.json');
    const token = json ? raw.slice(0, -5) : raw;
    // GHL-345 (Batch S): a token may name one of several review widgets (crm_review_widgets) instead of the
    // project's single settings widget; both answer the same page/JSON shape.
    const data = (await widget(token, req.query || {})) || (await widgetByToken(token));
    if (!data) return reply.code(404).send({ error: 'Widget not found' });
    reply.header('Cache-Control', 'public, max-age=300');
    if (json) { reply.header('Access-Control-Allow-Origin', '*'); return data; }
    return reply.type('text/html; charset=utf-8').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Reviews</title><style>${CSS}</style></head><body>${renderWidget(data)}</body></html>`);
  });
}
