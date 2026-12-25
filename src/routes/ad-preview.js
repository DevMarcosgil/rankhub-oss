// Batch T D-A5-043: the public ad preview page behind a share link (/share/ad-preview/<token>). The token is
// random and only its hash is stored (src/ads/preview.js); a revoked or expired link answers the same plain 404
// as an unknown one. No session, no project data beyond the one campaign's own spec, noindex.
import * as preview from '../ads/preview.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export default async function adPreviewRoutes(app) {
  app.get('/share/ad-preview/:token', async (req, reply) => {
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    const info = await preview.previewForToken(req.params.token).catch(() => null);
    if (!info) return reply.code(404).type('text/plain').send('This link is not valid any more.');
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(info.name)} — ad preview</title><style>body{font-family:system-ui,sans-serif;margin:24px;background:#f6f7f9}${preview.PREVIEW_CSS}</style></head><body><h1>${esc(info.name)}</h1><p>Ad preview — how the ads in this campaign read. Nothing here is live.</p>${preview.previewHtml(info.spec, { brand: info.name })}</body></html>`;
    return reply.type('text/html').send(html);
  });
}
