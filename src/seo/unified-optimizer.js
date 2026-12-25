// Unified optimizer queue (2026-11-30): ONE prioritized list across every surface that decides
// whether a local business gets found — Google organic (the SEO Optimizer's GSC + crawl queue),
// Bing (the same queue's bing-tagged rows, when the Bing lane is in), the GBP optimizer's Paige
// action queue, the backlink repository, and citation gaps from the ~80-source catalog.
//
// Pure functions over normalized inputs. Every action keeps the shape the SEO optimizer uses —
// { type, source, page, query, title, why, gain, gainBasis, fix } — plus its origin in `source`:
// 'google' | 'bing' | 'gbp' | 'backlinks' | 'citations'. Gains stay estimates with their basis in
// the row: GSC/Bing gains are impression math; GBP gains convert Paige points at a stated
// heuristic; backlink and citation gains are stated planning weights. Nothing here publishes,
// sends or edits anything — fixes are drafts for the owner to approve, per the house doctrine.

// Paige points -> queue gain. One recovered GBP point is worth roughly a few extra local
// actions/calls a month for a single-location contractor; 3 is the planning factor, stated
// wherever the number is used.
export const GBP_POINT_GAIN = 3;

export function normalizeGbpItems(items) {
  return (items || []).map((it) => ({
    type: 'gbp-fix',
    source: 'gbp',
    page: null, query: null,
    title: it.fix || it.check || 'GBP fix',
    why: [it.check, it.detail].filter(Boolean).join(' — '),
    gain: Math.max(1, Math.round((Number(it.pointsLost) || 0) * GBP_POINT_GAIN)),
    gainBasis: `GBP points lost ${it.pointsLost ?? '?'} × ${GBP_POINT_GAIN} (heuristic: one Paige point ≈ ${GBP_POINT_GAIN} clicks/calls a month for a local contractor — a planning weight, not a measurement)`,
    fix: {
      kind: 'gbp-draft',
      draft: (it.drafts || []).map((d) => d.text || d.draft || '').filter(Boolean).join('\n') || it.fix || '',
      note: 'Draft — approve in Local > GBP Optimizer, then paste it into the Business Profile yourself. Nothing is published from here.',
    },
    minutes: it.minutes ?? null,
    owner: it.owner ?? null,
  }));
}

// stats: { liveIndependent, liveOwnNetwork, liveReview, liveSpam, mentions } from the repository.
export function backlinkActions(stats = {}) {
  const out = [];
  const independent = Number(stats.liveIndependent) || 0;
  const own = Number(stats.liveOwnNetwork) || 0;
  const mentions = Number(stats.mentions) || 0;
  const spam = Number(stats.liveSpam) || 0;
  if (independent === 0) {
    out.push({
      type: 'backlink-first-independent',
      source: 'backlinks',
      page: null, query: null,
      title: 'Earn your first independent backlinks — every live link today is your own network',
      why: `The link repository counts ${own} live link(s) from your own sites and 0 from independent sites. Own-network links do not convince Google the business is trusted locally; the citation signups in this queue double as the first independent links (directories link back to the site).`,
      gain: 15,
      gainBasis: 'planning weight: the first independent local links are the highest-leverage link work a zero-authority domain can do (not a measured forecast)',
      fix: { kind: 'backlink-plan', draft: 'Work the tier-1 citation signups in this queue first (each creates an independent link), then pitch the unlinked mentions below, then local partners: suppliers, the chamber, sponsored teams and the jobs you already did — one real link each beats fifty directory clones.' },
    });
  }
  if (mentions > 0) {
    out.push({
      type: 'backlink-mention-outreach',
      source: 'backlinks',
      page: null, query: null,
      title: `Turn ${mentions} unlinked mention${mentions === 1 ? '' : 's'} into links`,
      why: `${mentions} page(s) already mention the business by name without linking. A short note to the page owner converts some of them — the cheapest independent links available.`,
      gain: mentions,
      gainBasis: '1 per unlinked mention (each conversion is one independent link; conversion is not guaranteed)',
      fix: { kind: 'outreach-draft', draft: 'Draft outreach (send it yourself): "Hi — thanks for mentioning us on [page]. Would you mind linking our name to [site]? It helps local customers find us. Happy to return the favor." Personalize the page and the favor before sending.' },
    });
  }
  if (spam > 0) {
    out.push({
      type: 'backlink-spam-review',
      source: 'backlinks',
      page: null, query: null,
      title: `Review ${spam} spam-class live link${spam === 1 ? '' : 's'} for disavow`,
      why: 'The repository classifies these live links as spam. A domain whose visible link profile is mostly spam carries a real (if modest) risk of being discounted; a disavow file is a one-time cleanup.',
      gain: 5,
      gainBasis: 'planning weight: risk reduction, not new traffic',
      fix: { kind: 'disavow-draft', draft: 'Export the spam-class referring domains from SEO > Backlink Audit, confirm none is a real local site, and upload the list as a disavow file in Search Console (and Bing Webmaster). Draft only — the owner uploads it.' },
    });
  }
  return out;
}

const keyOf = (a) => `${a.source}|${a.type}|${String(a.title || '').toLowerCase().replace(/\s+/g, ' ').trim()}`;

// mergeQueues({ seo, gbp, backlinks, citations }) -> one ranked queue. SEO rows arrive already
// shaped (source 'google' or 'bing'); the rest are normalized here or by their own builders.
export function mergeQueues({ seo = [], gbp = [], backlinks = [], citations = [] } = {}) {
  const all = [
    ...(seo || []).map((a) => ({ ...a, source: a.source || 'google' })),
    ...normalizeGbpItems(gbp),
    ...(backlinks || []),
    ...(citations || []),
  ];
  const seen = new Set();
  const deduped = all.filter((a) => { const k = keyOf(a); if (seen.has(k)) return false; seen.add(k); return true; });
  deduped.sort((a, b) => (b.gain || 0) - (a.gain || 0));
  return deduped.map((a, i) => ({ rank: i + 1, ...a }));
}

export function summarizeQueue(actions) {
  const bySource = {};
  let gain = 0;
  for (const a of actions || []) { bySource[a.source] = (bySource[a.source] || 0) + 1; gain += Number(a.gain) || 0; }
  return { total: (actions || []).length, gain, bySource };
}
