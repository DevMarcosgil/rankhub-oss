import { TOOLKITS } from '../ia.js';

const ROADMAP = [
  {
    title: 'Set a clear baseline',
    summary: 'Check what Google can crawl and where the important service searches rank today.',
    action: 'Start with one site crawl and a local rank check. Fix crawl blockers before spending time on more pages.',
    tools: ['dashboard', 'site-audit', 'rank-checker'],
  },
  {
    title: 'Find searches worth pursuing',
    summary: 'Learn how customers phrase a search, how much local demand exists, and which topics belong together.',
    action: 'Choose searches that match the services and towns you actually serve; use the keyword plan to keep related pages organized.',
    tools: ['keyword-overview', 'keyword-magic-tool', 'local-volume', 'keyword-strategy'],
  },
  {
    title: 'Make the page answer the search',
    summary: 'Create useful, specific pages that answer the customer’s question and make the next step clear.',
    action: 'Research the questions first, improve the page against the search results, then preview its title and description before publishing.',
    tools: ['topic-research', 'writing-assistant', 'on-page-checker', 'serp-simulator'],
  },
  {
    title: 'Fix blockers and build local trust',
    summary: 'Work through technical problems, keep business information accurate, and earn relevant local mentions and links.',
    action: 'Site Audit explains individual issues and recommended fixes. Opportunities gathers evidence-backed work in one list.',
    tools: ['opportunities', 'seo-checker', 'broken-links', 'backlink-gap', 'backlink-audit'],
    related: [
      { label: 'Google Business Profile checklist', href: '/local/gbp-optimization', blurb: 'Review profile completeness and the checks that affect local visibility.' },
      { label: 'Reviews and replies', href: '/local/reviews', blurb: 'Keep up with customer reviews; follow your normal request and response process.' },
      { label: 'Local listings', href: '/local/listings', blurb: 'Check whether important business directories have accurate details.' },
    ],
  },
  {
    title: 'Track, compare, and improve',
    summary: 'Watch the searches and pages that matter, compare competitors, and repeat the work that helps.',
    action: 'Review rankings regularly, look for pages or searches moving in the wrong direction, and choose the next fix from evidence.',
    tools: ['position-tracking', 'organic-rankings', 'top-pages', 'keyword-gap', 'backlinks', 'sensor', 'traffic-insights'],
  },
];

const SEO_TOOLKIT = TOOLKITS.find((toolkit) => toolkit.key === 'seo');

// Catalog blurbs sometimes name a free fetch as ($0). This guide is drawn on the Simple home,
// which must not quote a dollar figure, and on the SEO dashboard, where a Simple member must
// not see one either. The parenthetical is only that cost note; the sentence stays. A paid
// tool still shows its estimate on its own page, before Run, for a viewer who may see prices.
function guideBlurb(blurb) {
  return String(blurb || '').replace(/\s*\(\$[\d.,]+\)/g, '');
}

export function buildSeoGuide(project) {
  if (!SEO_TOOLKIT) throw new Error('SEO toolkit is missing from RankHub navigation');
  const projectQuery = project?.id ? `?project=${encodeURIComponent(String(project.id))}` : '';
  const toolFor = (tool) => ({
    slug: tool.slug,
    title: tool.title,
    blurb: guideBlurb(tool.blurb),
    href: `/seo/${tool.slug}${projectQuery}`,
    availability: tool.slug === 'traffic-insights' ? 'Google connection required' : '',
  });
  const bySlug = new Map(SEO_TOOLKIT.sections.flatMap((section) => section.tools.map((tool) => [tool.slug, tool])));
  const getTool = (slug) => {
    const tool = bySlug.get(slug);
    if (!tool) throw new Error(`SEO roadmap references missing tool: ${slug}`);
    return toolFor(tool);
  };

  return {
    disclaimer: 'No SEO tool or agency can guarantee a #1 ranking. RankHub helps you make informed improvements and track what changes.',
    issueFixHref: `/seo/site-audit${projectQuery}`,
    steps: ROADMAP.map((step, index) => ({
      number: index + 1,
      title: step.title,
      summary: step.summary,
      action: step.action,
      tools: step.tools.map(getTool),
      related: (step.related || []).map((link) => ({
        ...link,
        href: `${link.href}${projectQuery}`,
      })),
    })),
    toolGroups: SEO_TOOLKIT.sections.map((section) => ({
      title: section.title,
      tools: section.tools.map(toolFor),
    })),
  };
}
