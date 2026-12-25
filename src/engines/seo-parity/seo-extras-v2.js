/**
 * Remaining SEO / Ahrefs Parity Extras:
 * - GSC URL Inspection normalizer
 * - Local Competitor Finder (DataForSEO business_listings / local_finder)
 * - URL-based Onboarding Wizard (homepage HTML -> starter keywords & context)
 * - Per-subfolder Backlink Summary aggregator
 * - Content Studio Draft-Score version helper
 */

export function normalizeUrlInspection(raw = {}) {
  const idx = raw.inspectionResult?.indexStatusResult || raw;
  return {
    verdict: idx.verdict || 'UNKNOWN',
    coverage_state: idx.coverageState || null,
    indexing_state: idx.indexingState || null,
    robots_txt_state: idx.robotsTxtState || null,
    last_crawl_time: idx.lastCrawlTime || null,
    google_canonical: idx.googleCanonical || null,
    user_canonical: idx.userCanonical || null,
    is_indexed: idx.verdict === 'PASS',
    source: 'gsc_url_inspection',
    cost_usd: 0,
  };
}

export function normalizeLocalCompetitors(items = [], { excludeDomain = '', limit = 25 } = {}) {
  const excluded = excludeDomain.toLowerCase().replace(/^www\./, '');
  return items
    .map((b) => {
      const domain = String(b.domain || b.url || '')
        .replace(/^https?:\/\//i, '')
        .replace(/^www\./i, '')
        .split('/')[0]
        .toLowerCase();
      return {
        title: b.title || b.name || '',
        domain,
        category: b.category || b.primary_category || '',
        rating: Number(b.rating?.value ?? b.rating ?? 0),
        reviews_count: Number(b.rating?.votes_count ?? b.reviews_count ?? 0),
        address: b.address || '',
        phone: b.phone || '',
      };
    })
    .filter((b) => b.title && (!excluded || b.domain !== excluded))
    .sort((a, b) => b.reviews_count - a.reviews_count || b.rating - a.rating)
    .slice(0, limit);
}

export function buildOnboardingPlanFromHtml(url, html = '') {
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h2Matches = [...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)].map((m) =>
    m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  );

  const clean = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const title = clean(titleMatch?.[1]);
  const h1 = clean(h1Match?.[1]);

  const seedCandidates = Array.from(
    new Set([title, h1, ...h2Matches].filter((s) => s.length >= 4 && s.length <= 80))
  ).slice(0, 12);

  return {
    url,
    title,
    h1,
    starter_keywords: seedCandidates,
    suggested_context: {
      scope: `Primary site ${url}`,
      positioning: title || h1 || '',
      key_pages: [url],
    },
    source: 'homepage_scrape',
    cost_usd: 0,
  };
}

export function aggregateSubfolderBacklinks(backlinks = [], { depth = 1 } = {}) {
  const buckets = new Map();
  for (const bl of backlinks) {
    let subfolder = '/';
    try {
      const u = new URL(bl.target_url);
      const segs = u.pathname.split('/').filter(Boolean).slice(0, depth);
      subfolder = segs.length ? `/${segs.join('/')}` : '/';
    } catch {
      subfolder = '/';
    }
    if (!buckets.has(subfolder)) {
      buckets.set(subfolder, { subfolder, backlinks: 0, domains: new Set(), dofollow: 0 });
    }
    const b = buckets.get(subfolder);
    b.backlinks += 1;
    if (bl.source_domain) b.domains.add(bl.source_domain.toLowerCase());
    if (!bl.is_nofollow) b.dofollow += 1;
  }

  return Array.from(buckets.values())
    .map((b) => ({
      subfolder: b.subfolder,
      backlinks: b.backlinks,
      referring_domains: b.domains.size,
      dofollow_ratio: b.backlinks ? Number((b.dofollow / b.backlinks).toFixed(3)) : 0,
    }))
    .sort((a, b) => b.referring_domains - a.referring_domains || b.backlinks - a.backlinks);
}
