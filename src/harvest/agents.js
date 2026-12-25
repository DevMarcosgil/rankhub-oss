// Read-only descriptions of the JARVIS agents and which RankHub pages replace or feed them.
// Source: docs/KNOWLEDGE-INVENTORY.md sections 1 and 6. Credential entries are NAMES only.
const GH = 'https://example.com/operator-docs/';

export const AGENTS = [
  {
    key: 'jarvis', name: 'JARVIS', kind: 'Orchestrator (this repo)',
    does: 'Marcos\'s operating system. Handles Gmail, Calendar and briefs directly; routes everything else to the agents below. Owns the skills library, the memory index and the fleet goals. RankHub does not replace JARVIS; it gives the agents a shared place to read the same data.',
    pages: [['Settings > Connectors', '/settings/connectors'], ['Reports > Discoveries', '/reports/discoveries'], ['Assets', '/assets/list']],
    credentials: ['none in the cloud (uses the environment of each routine)'],
    docs: [['CLAUDE.md', 'CLAUDE.md'], ['fleet/RULES.md', 'fleet/RULES.md']],
  },
  {
    key: 'wanda', name: 'Wanda', kind: 'Routine, daily 10:00 UTC (plus Rentals, Barn, Steak variants)',
    does: 'Portfolio marketing agency: one quality-gated post a day across the portfolio sites, a Monday rank snapshot (SERP depth 100) per tracked keyword, a striking-distance and refresh queue, and GBP alignment for the two profiles. Works from the three SEO "Bibles" and the gbp-bible digest.',
    pages: [['SEO > Site Audit (Checklist tab)', '/seo/site-audit?tab=checklist'], ['SEO > Position Tracking', '/seo/position-tracking'], ['Reports > Portfolio audit', '/reports/portfolio-audit'], ['Local > GBP Audit', '/local/gbp-audit']],
    credentials: ['WP_APPPASS_FORSALELEXINGTONKY', 'WP_APPPASS_GMAIL', 'WP_APPPASS_GMAIL_08C1', 'WP_APPPASS_GMAIL_CF40', 'WP_APPPASS_CPSKY', 'WP_APPPASS_<DOMAIN> (rank-and-rent, Barn, Steak)', 'DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD', 'BASIC_AUTH_B64'],
    docs: [['fleet/goals/wanda.md', 'fleet/goals/wanda.md'], ['fleet/routines/wanda/prompt.md', 'fleet/routines/wanda/prompt.md'], ['seo-checklist-optimization skill', '.claude/skills/seo-checklist-optimization/SKILL.md']],
    replaces: 'RankHub feeds Wanda\'s audit module: the portfolio table and the 276+ check pack are the same doctrine, run on demand instead of once a week.',
  },
  {
    key: 'sunny', name: 'Sunny', kind: 'Routine, 2 fires a day (11:00 and 20:30 UTC)',
    does: 'Social agent: 4 posts a day on 4 Facebook pages in fixed slots, one live and the next scheduled through Graph, per-page metrics with a reach-drop trip wire, plus Instagram, LinkedIn and GBP drafts. Social and conversion only, never web pages. The Affordable Property Repairs page is fenced off.',
    pages: [['Social > Poster', '/social/poster'], ['Social > Poster rules (the publish gate)', '/social/poster-rules'], ['Social > Content Insights', '/social/content-insights']],
    credentials: ['FB_PAGE_TOKEN_* (4 pages)', 'FB_USER_TOKEN_LL', 'FB_APP_ID', 'FB_APP_SECRET', 'GOOGLE_OAUTH_REFRESH', 'GOOGLE_OAUTH_SECRET', 'WP_APPPASS_FORSALELEXINGTONKY'],
    docs: [['fleet/goals/sunny.md', 'fleet/goals/sunny.md'], ['projects/sunny/ANTI-SLOP-GATE.md', 'projects/sunny/ANTI-SLOP-GATE.md'], ['pre-publish-qa skill', '.claude/skills/pre-publish-qa/SKILL.md']],
    replaces: 'RankHub Poster runs the same gate (prePublishQA) on anything queued here. Two schedulers on one page is a risk, so RankHub only has the Acme Roofing page token for now.',
  },
  {
    key: 'steve', name: 'Steve Jobs', kind: 'Routine, daily 12:00 UTC',
    does: 'GoHighLevel operations on the Affordable Property Service sub-account: leads, pipeline, conversations, calendar. Sends approved partner campaigns; customer comms are drafts only. One sequence per contact across all brands.',
    pages: [['Settings > Connectors (GoHighLevel)', '/settings/connectors'], ['Local > Review Management', '/local/reviews'], ['Assets (GHL location row)', '/assets/list']],
    credentials: ['GHL_PIT', 'GHL_PIT_STEVE', 'GHL_API_KEY_STEVE', 'GHL_LOCATION_ID', 'GOOGLE_OAUTH_*', 'WP_APPPASS'],
    docs: [['fleet/goals/steve.md', 'fleet/goals/steve.md'], ['projects/stevejobs/DOCTRINE-STEVE.md', 'projects/stevejobs/DOCTRINE-STEVE.md']],
    replaces: 'RankHub only reads GHL (contacts and webhook); Steve stays the writer.',
  },
  {
    key: 'paige', name: 'Paige', kind: 'Skill (not an agent)',
    does: 'Merchynt-style Google Business Profile audit: 9 blocks, 100 points, from DataForSEO my_business_info, my_business_updates and reviews. Wired into Wanda\'s Monday brief.',
    pages: [['Local > GBP Audit', '/local/gbp-audit'], ['Local > GBP Optimization', '/local/gbp-optimization'], ['Local > Review Management', '/local/reviews']],
    credentials: ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD'],
    docs: [['paige skill', '.claude/skills/paige/SKILL.md'], ['PAIGE-AUDIT.md', '.claude/skills/paige/references/PAIGE-AUDIT.md'], ['gbp-bible WANDA-DIGEST', '.claude/skills/gbp-bible/references/WANDA-DIGEST.md']],
    replaces: 'Replaced by Local > GBP Audit: same 9 blocks and points, run from a button with the cost shown.',
  },
  {
    key: 'sentinel', name: '@sentinel', kind: 'Subagent + biweekly routine',
    does: 'Reads vendor changelogs for every row of the tool inventory, diffs them against docs/protocols/, keeps the 120-day deadline board and proposes changes. Proposes only, never applies.',
    pages: [['Reports > Discoveries', '/reports/discoveries'], ['Settings > Connectors', '/settings/connectors']],
    credentials: ['none'],
    docs: [['.claude/agents/sentinel.md', '.claude/agents/sentinel.md'], ['docs/protocols/00-TOOL-INVENTORY.md', 'docs/protocols/00-TOOL-INVENTORY.md']],
    replaces: 'Feeds RankHub: its deadlines (for example Meta data access expiring 2026-11-11) are shown on Assets.',
  },
  {
    key: 'friday', name: 'Friday', kind: 'Routine, daily',
    does: 'Daily portfolio report: what got posted on every site, Wanda\'s state, Search Console ranking detail for the sc-domain properties, DataForSEO balance, emailed.',
    pages: [['Reports > Portfolio audit', '/reports/portfolio-audit'], ['Traffic > Get Started (Google connector)', '/traffic/get-started'], ['Reports > Schedules', '/reports/schedules']],
    credentials: ['GOOGLE_OAUTH_REFRESH', 'GOOGLE_OAUTH_SECRET', 'WP_APPPASS', 'BASIC_AUTH_B64'],
    docs: [['fleet/routines/friday', 'fleet/routines/friday/prompt.md']],
    replaces: 'Portfolio audit covers the site-health half; Search Console detail needs the Google connector consent.',
  },
  {
    key: 'intel', name: 'Intel Weekly', kind: 'Routine, weekly',
    does: 'Runs every DataForSEO collector and writes a judgement brief.',
    pages: [['SEO > Domain Overview', '/seo/domain-overview'], ['Traffic > Competitor Monitoring', '/traffic/competitor-monitoring'], ['Reports > Discoveries', '/reports/discoveries']],
    credentials: ['DATAFORSEO_LOGIN', 'DATAFORSEO_PASSWORD'],
    docs: [['fleet/routines/intel-weekly', 'fleet/routines/intel-weekly/prompt.md']],
  },
].map((a) => ({ ...a, docs: a.docs.map(([label, p]) => ({ label, url: GH + p, path: p })), pages: a.pages.map(([label, href]) => ({ label, href })) }));
