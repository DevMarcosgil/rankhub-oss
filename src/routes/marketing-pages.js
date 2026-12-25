/**
 * Ad-matched marketing landing pages (Dec 15, 2026): one public page per
 * competitor ad theme cluster, built from the features-pages blueprint and
 * its DataForSEO ads addendum. Each page answers the same search intent as
 * the incumbent ads in RankHub's own words, with the target keywords and ad
 * angles recorded in the catalog (src/marketing/catalog.js) so a future Ads
 * campaign maps 1:1 ad -> page. Copy doctrine (Marcos): benefits lead, no
 * price upfront; only /pricing (and /es/pricing) carry numbers, late.
 *
 * Pages are pure renders from the catalog — no DB, no session data — and are
 * public by design (paths are in the src/security.js PUBLIC set). Canonical
 * URLs follow config.appUrl, so the verticalagent.app cutover is a config
 * flip, not a rebuild. Also serves /llms.txt from the same catalog.
 */

import { config } from '../config.js';
import { ALL_MARKETING_PAGES } from '../marketing/catalog.js';
import { renderMarketingPage, renderLlmsTxt } from '../marketing/render.js';
import { renderPublicChangelog } from '../marketing/changelog.js';

export default function marketingPagesRoutes(app) {
  // Dec 20, 2026: /for/roofing is the trade-name URL buyers type; the page
  // itself lives at /for/roofers (the sitemap canonical). One hop, permanent.
  app.get('/for/roofing', async (_req, reply) => reply.redirect('/for/roofers', 301));

  for (const page of ALL_MARKETING_PAGES) {
    app.get(page.path, async (req, reply) => {
      const html = renderMarketingPage(page, {
        origin: config.appUrl,
        signupEnabled: config.signupEnabled,
        member: req.auth?.kind === 'session',
      });
      return reply
        .header('Cache-Control', 'public, max-age=300')
        .type('text/html; charset=utf-8')
        .send(html);
    });
  }

  app.get('/changelog', async (req, reply) => {
    const html = renderPublicChangelog({
      origin: config.appUrl,
      signupEnabled: config.signupEnabled,
      member: req.auth?.kind === 'session',
    });
    return reply
      .header('Cache-Control', 'public, max-age=300')
      .type('text/html; charset=utf-8')
      .send(html);
  });

  app.get('/llms.txt', async (_req, reply) => {
    return reply
      .header('Cache-Control', 'public, max-age=3600')
      .type('text/plain; charset=utf-8')
      .send(renderLlmsTxt(config.appUrl));
  });
}
