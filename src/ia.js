// Information architecture: the single source of truth for navigation, routes and
// tool pages. Every tool is /<toolkit>/<slug>. Handlers live in src/tools/<toolkit>/*.js
// and register themselves under `<toolkit>/<slug>` (see src/tools/registry.js).
//
// inputs: which header inputs the page shows. domain|keyword|url|location|device|date|competitors|prompt
// source: which data lane feeds it (shown in the footer and in the empty state).

import { config } from './config.js'; // W8.6: the Events entry shows only with CRM_EVENTS
const T = (slug, title, blurb, inputs = ['domain', 'location'], extra = {}) => ({ slug, title, blurb, inputs, ...extra });

export const TOOLKITS = [
  {
    key: 'seo',
    app: 'seo',
    title: 'SEO',
    tagline: 'Rankings, audits, keywords and links for one domain.',
    sections: [
      { title: 'Overview', tools: [T('optimizer', 'SEO Optimizer', 'The action queue: what to fix next, ranked by estimated gain, each with a generated draft fix (titles, metas, content briefs, internal links, audit fixes). Search Console + GA4 + own crawl + link repository. Drafts only — nothing is published from here.', ['project'], { source: 'Google Search Console + own crawl' }), T('ai-optimizer', 'AI Optimizer', 'One queue across every surface: Google + Bing organic actions, the GBP optimizer queue, backlink actions and citation gaps from the ~80-source catalog, ranked by estimated gain with the formula or heuristic in each row. A button press lets the workspace AI write richer drafts for the top thin actions. Drafts only — nothing is published from here.', ['project'], { source: 'Search Console + Bing Webmaster + GBP audit + link repository + listings check' }), T('ai-evidence-workbench', 'AI SEO Evidence Workbench', 'Review linkable assets, raw page-source answers, engine concentration, and a traffic-loss drill with concrete next steps. No fetches or publishing.', ['project'], { source: 'operator-supplied evidence' }), T('dashboard', 'Dashboard', 'Project health at a glance: audit score, visibility, tracked keywords, spend.', ['project']), T('opportunities', 'Opportunities', 'Every fix we already have evidence for, in one list: keywords to push, broken backlinks to reclaim, 404s to redirect, internal links to add and Site Audit errors, each with why, effort and the tool that fixes it. Stored data only.', ['project'], { source: 'own data on disk ($0)' })] }, // r12-seo BQ-08
      {
        title: 'Site performance',
        tools: [
          T('site-audit', 'Site Audit', 'Our own crawler. Errors, warnings and notices with a documented health score and a diff against the last crawl.', ['project'], { source: 'own crawler' }),
          T('uiux-checker', 'UI/UX Checker', 'The human side of the audit: fetches the homepage and top landing pages and scores what a phone visitor gets — viewport, tap targets, the fold, click-to-call, form friction, trust proof, contrast, layout-shift risks and HTML/CSS hygiene. Every issue carries measured evidence and a draft CSS/HTML fix snippet. Drafts only — nothing is edited from here.', ['project'], { source: 'own fetch of the live site ($0)' }),
          T('log-file-analysis', 'Log File Analysis', 'Upload a web server access log (plain or .gz) and see how Googlebot, Bingbot and AI crawlers (GPTBot, ClaudeBot, PerplexityBot and more) crawl the site: hits per day, status codes, most-crawled URLs, crawl budget spent on errors and redirects, and pages the Site Audit found that no search crawler requested. Free; only counts are stored, never IP addresses.', ['project', 'date'], { source: 'access logs you upload' }),
          T('position-tracking', 'Position Tracking', 'Rank checks per keyword, location and device (daily or weekly when the project opts in; top 30 by default, up to 100). Visibility %, estimated traffic, SERP features, whether we are cited in the AI Overview and listed in the local pack, optional Bing, keyword clusters by SERP overlap.', ['project', 'location', 'device', 'date', 'range'], { source: 'DataForSEO SERP' }),
          T('research-desk', 'Research Desk', 'Stored result rows from rank checks, issue history across crawls, work with a measured outcome, a change timeline, pages joined to the crawl and to Search Console and GA4, and a timeline per place.', ['project'], { source: 'RankHub database' }),
        ],
      },
      {
        title: 'Competitive analysis',
        tools: [
          T('domain-overview', 'Domain Overview', 'Organic and paid footprint of any domain: keywords, estimated traffic, authority, top competitors.', ['domain', 'competitors', 'location', 'range'], { source: 'DataForSEO Labs' }),
          T('site-redesign', 'Site Redesign', 'The layout learner: fingerprints your pages and the top competitors\' homepages — hero, section order, CTAs, trust proof, services, schema — diffs them, and proposes a redesign: prioritized moves with competitor evidence, draft HTML/CSS fix snippets, and a full landing-page template in the consensus layout with your content slots marked. Competitors come from the page input, live SERPs for tracked keywords, or the link repository seeds ($0). Proposal only — nothing is applied to a live site.', ['project', 'competitors', 'keyword', 'location'], { source: 'own fetch of live sites ($0) + optional DataForSEO SERP' }),
          T('organic-rankings', 'Organic Rankings', 'Every keyword a domain ranks for, with position, volume, URL and intent.', ['domain', 'location', 'device', 'range'], { source: 'DataForSEO Labs' }),
          T('top-pages', 'Top Pages', 'Pages that earn the most organic traffic on a domain.', ['domain', 'location', 'range'], { source: 'DataForSEO Labs' }),
          T('compare-domains', 'Compare Domains', 'Up to five domains side by side on keywords, traffic and authority.', ['domain', 'competitors', 'location', 'range'], { source: 'DataForSEO Labs' }),
          T('keyword-gap', 'Keyword Gap', 'Keywords competitors rank for that you do not, and the shared set.', ['domain', 'competitors', 'location'], { source: 'DataForSEO Labs' }),
          T('backlink-gap', 'Backlink Gap', 'Referring domains that link to competitors but not to you.', ['domain', 'competitors'], { source: 'DataForSEO Backlinks' }),
          T('page-gap', 'Page Gap', 'Keywords a competitor page ranks for and your page does not, and the keywords you share with it. Page against page, not domain against domain.', ['url', 'competitors', 'location'], { source: 'DataForSEO Labs page intersection' }),
        ],
      },
      {
        title: 'Keyword research',
        tools: [
          T('keyword-overview', 'Keyword Overview', 'Volume, difficulty, CPC, intent, trend and the live top-10 for one keyword.', ['keyword', 'location'], { source: 'DataForSEO Labs + SERP' }),
          T('keyword-magic-tool', 'Keyword Magic Tool', 'Broad ideas, suggestions, related terms and questions for a seed keyword, with filters.', ['keyword', 'location'], { source: 'DataForSEO Labs', aka: 'Keyword Explorer' }),
          T('local-volume', 'Local Search Volume', 'City-level monthly searches (Google Ads Keyword Planner) for each project market, side by side, cached 30 days.', ['project', 'keyword', 'location'], { source: 'DataForSEO Google Ads search volume' }),
          T('keyword-strategy', 'Keyword Strategy Builder', 'Saved lists, clusters and a pillar / subpage plan you can hand to a writer.', ['project'], { source: 'own clustering on Labs data' }),
        ],
      },
      {
        title: 'Content ideas',
        tools: [
          T('writing-assistant', 'SEO Writing Assistant', 'Paste a draft: readability, keyword density, recommended terms from the top-10 snippets.', ['keyword', 'location'], { source: 'own analysis + cached SERP' }),
          T('topic-research', 'Topic Research', 'Subtopics, questions and headline patterns around a topic.', ['keyword', 'location'], { source: 'DataForSEO Labs + SERP titles' }),
        ],
      },
      {
        title: 'Link building',
        tools: [
          T('backlinks', 'Backlinks', 'Live backlink index for a domain: anchors, dofollow share, new and lost.', ['domain', 'competitors', 'range'], { source: 'DataForSEO Backlinks' }),
          T('referring-domains', 'Referring Domains', 'Domains linking to a target, with our authority score and spam signals.', ['domain', 'range'], { source: 'DataForSEO Backlinks' }),
          T('backlink-audit', 'Backlink Audit', 'Toxicity heuristic: low authority, spam TLDs, anchor spam, link farms.', ['domain'], { source: 'own heuristic on Backlinks data' }),
          T('competitor-backlinks', 'Competitor Backlinks', 'Add a competitor and list every backlink our scraper can find and verify, plus the links to them but not us.', [], { source: 'RankHub backlink engine (search + crawler)' }),
          T('backlink-engine', 'Link Scraper', 'Our own backlink scraper: find candidate pages, verify each link, unlinked mentions, run log and spend.', ['domain'], { source: 'RankHub backlink engine (search + crawler)' }),
          T('citations', 'Citations', 'The citation work queue for the AEO dominance workflow: every citation target for the business — the seeded link-gap directories plus custom targets the catalog cannot hold (niche indexes, review sites) — with its type, its status (not started, prepared, filled, submitted, live, blocked, rejected), the exact listing copy packet used, and the submitted date. One row per target, shared with the Directory Tracker. Tracking only — nothing is submitted from here.', ['project'], { source: 'own tracker (migrations 528 + 814)' }),
          T('directory-tracker', 'Directory Tracker', 'The directory work queue: search the full catalog (the 78-source citation catalog plus the verified link-gap directories it did not carry), track each listing from not started to live with its URL, blocked reasons and notes. Seeded with the verified targets that list competitors but not you. Tracking only — nothing is submitted from here.', ['project'], { source: 'own catalog + tracker (migration 528)' }),
          T('content-discovery', 'Content Discovery', 'Find the news, blog and organization pages that mention a topic or a competitor (link prospects), and watch the web for your own brand name with a check for a link back.', ['keyword'], { source: 'DataForSEO Content Analysis' }),
        ],
      },
      {
        title: 'Extras',
        tools: [
          T('sensor', 'Sensor', 'SERP volatility measured from our own tracked keywords. Needs 7 days of data.', ['project', 'range'], { source: 'own tracked SERPs' }),
          T('authority-score', 'Authority Score', 'Top domains by RankHub Authority in the data we have collected.', ['project'], { source: 'own data', aka: 'Authority Rank' }),
          T('on-page-checker', 'On-Page Checker', 'One page versus the top-10 for a keyword: title, H1, URL, word count, ideas.', ['url', 'keyword', 'location'], { source: 'own analysis + cached SERP' }),
          T('traffic-insights', 'Organic Traffic Insights', 'Search Console and GA4 merged per page. Needs the Google connector.', ['project'], { source: 'Google Search Console + GA4' }),
          ...(config.seo.opportunities ? [T('search-opportunities', 'Search Opportunities', 'Pages that rank 4 to 20 in Search Console, scored 0 to 100 from impressions, GA4 key-event rate and position. Each score shows its three parts and the real numbers; a page with a missing input says partial and gets no score. Needs the Google connector.', ['project'], { source: 'Google Search Console + GA4' })] : []), // open-seo gap audit item 2 (SEO_OPPORTUNITIES)
          ...(config.seo.field2029 ? [T('field-2029', 'Field-to-Search & Agentic Hub', 'Turn locked Field Estimates into k-anonymous (n>=5) local cost-band proof, score 2029 AI/buyer-agent readiness, preview opt-in /pros/<domain>/llms.txt and agent.json endpoints, and reconcile Search & AI surfaces to Books revenue in integer cents.', ['project'], { source: 'Field Estimates + Books Ledger + Project Profile ($0)' })] : []), // 2029 retrospective bridge (SEO_FIELD_2029)
        ],
      },
      {
        title: 'Quick checks',
        tools: [
          T('seo-checker', 'SEO Checker', 'One URL, one score: 41 checks in 8 areas (snippet, speed, crawl access, content, mobile and accessibility, technical trust, social and local, links), each with a fix.', ['url'], { source: 'own fetch + PageSpeed Insights' }),
          T('agent-readiness', 'AI Agent Readiness', 'Can AI crawlers and browsing agents reach, read, cite and act on a page: bot access, llms.txt, server-rendered text, structured data, landmarks, labelled forms.', ['url'], { source: 'own fetch' }),
          T('serp-simulator', 'SERP Snippet Preview', 'See how a title, URL and description render in Google results on desktop and mobile, with pixel-width truncation.', ['url'], { source: 'own (no data call)' }),
          T('serp-checker', 'SERP Checker', 'The live top 100 for a keyword in a city, desktop or mobile, with SERP features. Priced before Run.', ['keyword', 'location', 'device'], { source: 'DataForSEO SERP' }),
          T('rank-checker', 'Keyword Rank Checker', 'Where a domain ranks right now for up to 20 keywords in one city, without setting up tracking. Priced before Run.', ['domain', 'location', 'device'], { source: 'DataForSEO SERP' }),
          T('sitemap-generator', 'Sitemap Generator', 'An XML sitemap built from our latest crawl of the project (indexable 200 pages only), ready to download.', ['project'], { source: 'own crawler' }),
          T('broken-links', 'Broken Links', 'Every broken link, image and script on the project site (404s, dead hosts, timeouts), found by crawling up to 100 pages with Linkinator. Free (our own fetch) and only on Run; private and internal addresses are refused.', ['project'], { source: 'own crawler (Linkinator)' }),
        ],
      },
    ],
  },
  {
    key: 'ai',
    app: 'seo',
    title: 'AI',
    tagline: 'How large language models talk about your brand.',
    sections: [
      {
        title: 'AI visibility',
        tools: [
          T('visibility', 'Visibility Overview', 'Share of tracked prompts where your brand is mentioned or cited, per engine.', ['project', 'range'], { source: 'DataForSEO AI Optimization' }),
          T('aeo-pack', 'AEO Pack (GBP-first)', 'Per-project AEO report from the sources AI local answers are built from: GBP completeness, review velocity, citation consistency, and Search Console generative-AI performance. No blended score. Import action: run=1&action=import-gsc with the GSC pull JSON in draft.', ['project'], { source: 'GBP snapshot + reviews + listing checks + Search Console generative-AI import' }),
          T('competitor-research', 'Competitor Research', 'Brands that appear in the same answers as yours.', ['project'], { source: 'DataForSEO AI Optimization' }),
          T('prompt-research', 'Prompt Research', 'Prompts people ask AI engines around your topics.', ['keyword'], { source: 'DataForSEO AI keyword data' }),
          T('brand-performance', 'Brand Performance', 'Mentions, citations and position in answers over time.', ['project'], { source: 'own tracked runs' }),
          T('perception', 'Perception', 'How the engines describe you: sentiment and the adjectives they use.', ['project'], { source: 'own tracked runs' }),
          T('narrative-drivers', 'Narrative Drivers', 'Which sources the engines cite when they describe you.', ['project'], { source: 'own tracked runs' }),
          T('questions', 'Questions', 'Question-shaped prompts where you appear or are missing.', ['project'], { source: 'own tracked runs' }),
          T('prompt-tracking', 'Prompt Tracking', 'Your tracked prompt list, run on a schedule, per engine.', ['project'], { source: 'DataForSEO AI Optimization / Claude API' }),
        ],
      },
    ],
  },
  {
    key: 'traffic',
    app: 'seo',
    title: 'Traffic & Market',
    tagline: 'Real traffic where a connector exists; estimates where it does not, and we say which.',
    sections: [
      {
        title: 'Overview',
        tools: [
          T('get-started', 'Get Started', 'Connect Google Analytics 4 and Search Console to unlock real channel data.', ['project'], { source: 'Google connector' }),
          T('overview', 'Traffic Overview', 'Estimated organic traffic for any domain. Real sessions for connected sites.', ['domain', 'location'], { source: 'DataForSEO Labs / GA4' }),
          T('market-overview', 'Market Overview', 'Your competitor set compared on organic keywords, traffic and authority.', ['domain', 'competitors', 'location'], { source: 'DataForSEO Labs' }),
          T('top-pages', 'Top Pages', 'Pages with the most traffic. Real pages for connected sites.', ['domain', 'location'], { source: 'DataForSEO Labs / GA4' }),
          T('competitor-monitoring', 'Competitor Monitoring', 'Watchlist of competitor domains with monthly deltas.', ['project'], { source: 'DataForSEO Labs' }),
        ],
      },
      {
        title: 'Channels',
        tools: [
          T('channel-ai', 'AI Traffic', 'Sessions referred by AI assistants (GA4 referrers).', ['project'], { source: 'GA4' }),
          T('ai-referrals', 'AI Referrals', 'AI-referred sessions split by engine (ChatGPT, Perplexity, Gemini, Claude, Copilot) with landing pages and conversions vs the whole site (AISEO-021).', ['project'], { source: 'GA4' }),
          T('channel-referral', 'Referral', 'Referral sessions and sources.', ['project'], { source: 'GA4' }),
          T('channel-organic-search', 'Organic Search', 'Organic sessions by engine and landing page.', ['project'], { source: 'GA4 / GSC' }),
          T('channel-paid-search', 'Paid Search', 'Paid search sessions and campaigns.', ['project'], { source: 'GA4' }),
          T('channel-organic-social', 'Organic Social', 'Sessions from unpaid social.', ['project'], { source: 'GA4' }),
          T('channel-paid-social', 'Paid Social', 'Sessions from paid social.', ['project'], { source: 'GA4' }),
          T('channel-email', 'Email', 'Sessions from email campaigns.', ['project'], { source: 'GA4' }),
          T('channel-display', 'Display', 'Sessions from display advertising.', ['project'], { source: 'GA4' }),
        ],
      },
      {
        title: 'Structure',
        tools: [
          T('sources-destinations', 'Sources & Destinations', 'Where visitors come from and where they go next.', ['project'], { source: 'GA4' }),
          T('subfolders-subdomains', 'Subfolders & Subdomains', 'Traffic by site section and subdomain.', ['domain', 'location'], { source: 'DataForSEO Labs / GA4' }),
          T('page-groups', 'Page Groups', 'Your own URL groupings with combined metrics.', ['project'], { source: 'GA4 / GSC' }),
        ],
      },
      {
        title: 'Audience & regions',
        tools: [
          T('regions', 'Regions', 'Traffic by country and US state.', ['project'], { source: 'GA4' }),
          T('audience-demographics', 'Demographics', 'Age and gender of visitors.', ['project'], { source: 'GA4' }),
          T('audience-overlap', 'Overlap', 'Audience overlap between domains. Not available without clickstream data; we say so.', ['project'], { source: 'not available' }),
          T('audience-behavior', 'Behavior', 'Engagement, pages per session, bounce.', ['project'], { source: 'GA4' }),
        ],
      },
      {
        title: 'Trends',
        tools: [
          T('daily-trends', 'Daily Trends', 'Daily sessions for connected sites.', ['project'], { source: 'GA4' }),
          T('bulk-analysis', 'Bulk Analysis', 'Paste up to 100 domains for traffic estimates.', ['project'], { source: 'DataForSEO Labs bulk traffic' }),
          ...(config.seo.ga4Health ? [T('ga4-health', 'GA4 Measurement Health', 'Is GA4 recording traffic and leads: data in the last 48 hours, key events, enhanced measurement, site search, self-referrals, (not set) share. Each check says pass, warn or fail with the measured value. Needs the Google connector.', ['project'], { source: 'GA4 Admin API + Data API' })] : []), // open-seo gap audit item 7 (SEO_GA4_HEALTH)
          T('trending-websites', 'Trending Websites', 'Rising domains in your category from Labs data.', ['domain', 'location'], { source: 'DataForSEO Labs' }),
        ],
      },
    ],
  },
  {
    key: 'local',
    app: 'seo',
    title: 'Local',
    tagline: 'Google Business Profile, reviews, map rankings and listings.',
    sections: [
      {
        title: 'Local',
        tools: [
          T('dashboard', 'Dashboard', 'Profile card, review velocity, map rank summary.', ['project'], { source: 'DataForSEO Business Data' }),
          T('listings', 'Listing Management', 'NAP consistency across the directories that show up for your name and phone.', ['project'], { source: 'DataForSEO SERP' }),
          T('reviews', 'Review Management', 'Reviews with drafted replies you approve before posting.', ['project'], { source: 'DataForSEO Business Data + Claude' }),
          T('gbp-optimization', 'GBP Optimization', 'Our scored checklist for a complete, compliant profile.', ['project'], { source: 'own rubric' }),
          T('gbp-audit', 'GBP Audit', 'Paige-style score out of 100 in 9 blocks plus the GBP bible rules B1-B8, with fixes and reply drafts. Explicit Run, cost shown, cached 1 day.', ['project'], { source: 'DataForSEO Business Data + gbp-bible' }),
          T('gbp-optimizer', 'GBP Optimizer', 'Find any business by name + city, CID or Place ID and turn its Paige score into a prioritized action queue: every fix carries an owner, minutes, and a one-tap-approve draft that is never published automatically. Includes the white-label client report.', ['project'], { source: 'DataForSEO Maps SERP / Business Listings + Business Data (public data)' }),
          T('gbp-agent', 'GBP AI Agent', 'Draft posts and replies from your profile and reviews. Never publishes on its own.', ['project'], { source: 'Claude API' }),
          T('gbp-description', 'GBP Description Writer', 'Draft a 750-character Business Profile description from the real profile and site facts, checked against the GBP rules before you copy it.', ['project'], { source: 'Claude API + gbp-bible' }),
          T('review-link', 'Review Link + QR', 'The direct Google review link for the profile and a printable QR code. Requests themselves go out through GoHighLevel.', ['project'], { source: 'DataForSEO Business Data' }),
          T('map-rank', 'Map Rank Tracker', 'N x N grid of Maps results around your business for a keyword. Metered.', ['project', 'keyword'], { source: 'DataForSEO Maps SERP' }),
        ],
      },
    ],
  },
  {
    key: 'content',
    app: 'seo',
    title: 'Content',
    tagline: 'Briefs, drafts and optimization backed by the SERP.',
    sections: [
      {
        title: 'Content',
        tools: [
          T('dashboard', 'Dashboard', 'Your documents and their scores.', ['project'], { source: 'own data' }),
          T('article-generator', 'AI Article Generator', 'Full draft from a brief. Needs the Claude key.', ['keyword', 'location'], { source: 'Claude API' }),
          T('optimizer', 'Content Optimizer', 'Score an existing page against the top-10 and get term suggestions.', ['url', 'keyword', 'location'], { source: 'own analysis + cached SERP' }),
          T('repurpose', 'Repurpose', 'Turn one piece into posts, emails and summaries.', ['project'], { source: 'Claude API' }),
          T('topic-finder', 'Topic Finder', 'Clusters of keyword ideas with questions.', ['keyword', 'location'], { source: 'DataForSEO Labs' }),
          ...(config.seo.contentEngine ? [T('research-engine', 'Research Content Engine', 'G-06: FAQ / cost / what-happens-next pages for research queries (AI Overviews: 92% informational, 97% hybrid, 15% local-intent — Whitespark), mined from this project\'s Brain SOPs + tracked keywords and drafted from the SOPs\' own pricing-scrubbed words into an owner review queue. Approve (owner/admin, site_id) files an UNPUBLISHED site page; the engine never publishes. Actions: run=1&action=generate|edit|approve|reject.', ['project'], { source: 'Brain SOPs + tracked keywords (own data, $0)' })] : []), // G-06 CONTENT_ENGINE
          T('brief-generator', 'SEO Brief Generator', 'Outline, terms, questions and competitors for a target keyword.', ['keyword', 'location'], { source: 'cached SERP + Claude' }),
          T('my-content', 'My Content', 'Saved drafts and briefs.', ['project'], { source: 'own data' }),
        ],
      },
    ],
  },
  {
    key: 'ads',
    app: 'seo',
    title: 'Ads',
    tagline: 'What competitors pay for, and a plan for what you should.',
    sections: [
      {
        title: 'Ads',
        tools: [
          T('get-started', 'Get Started', 'What the Ads toolkit can and cannot see.', ['project'], { source: 'DataForSEO SERP paid items' }),
          T('launch-assistant', 'Ads Launch Assistant', 'Keyword groups and ad copy for a first campaign.', ['keyword', 'location'], { source: 'DataForSEO Labs + Claude' }),
          T('ads-agent', 'Ads AI Agent', 'Drafts ad copy variants from your landing page.', ['url'], { source: 'Claude API' }),
          T('advertising-research', 'Advertising Research', 'Paid keywords and ad copies seen in the SERP for a domain.', ['domain', 'location'], { source: 'DataForSEO Labs + SERP' }),
          T('pla-research', 'PLA Research', 'Shopping (product listing) results for a keyword or merchant.', ['keyword', 'location'], { source: 'DataForSEO Merchant' }),
        ],
      },
    ],
  },
  // Data Router Phase 1 (2026-12-14): exists only while DATA_ROUTER=1 (config.dataRouter). With the
  // flag off the toolkit is absent entirely — the API answers 404 unknown_tool, same as any tool
  // that does not exist. Handlers: src/tools/data-router.js (loaded only under the same flag).
  // Harness Wave 1 — The Brief (2026-12-14): exists only while HARNESS_BRIEF=1 (config.harness.brief).
  // With the flag off the toolkit is absent entirely — the API answers 404 unknown_tool. Handlers:
  // src/tools/harness.js (loaded only under the same flag). Both tools are read-only.
  ...(config.harness?.brief || config.harness?.worklog || config.harness?.spine || config.harness?.policy || config.harness?.sops || config.harness?.delegate || config.harness?.brain || config.harness?.customTools || config.harness?.seats || config.harness?.verticalPacks || config.harness?.fieldCapture || config.harness?.moneyOut || config.harness?.detectors || config.flows?.routinesEnabled || config.liveEdit ? [{
    key: 'harness',
    app: 'seo',
    title: 'Harness',
    tagline: 'The brief: this business\'s constitution, current state and standing orders for a connecting AI — read first, every session.',
    sections: [
      {
        title: 'Session start',
        tools: [
          ...(config.harness?.brief ? [
            T('brief', 'Harness Brief', 'Assemble the session brief for a project: the business constitution, live business state (jobs, money), the policy and meter snapshot, the owner profile, and the Brain snapshot. Read-only, spends nothing; call this first.', ['project']),
            T('constitution', 'Business Constitution', 'Read the versioned business constitution the owner maintains in RankHub settings. Read-only — writes go through profile-update, gated on the owner\u2019s approval.', ['project']),
            T('profile-update', 'Business Profile — Update', 'Read or change the business profile (the constitution): business identity (name, legal/trade name, domain, phone, email), services (upsert by name — prices inside a service entry are refused), service areas, greeting, voice, standing rules, hours and price anchors. Read returns the full stored profile. A change (action=update, run=true) is Tier 3: an API key\u2019s write files as a proposal in the owner approval queue and lands only on the owner\u2019s approval; an owner session writes directly. Unknown fields are refused; the response returns the stored profile.', ['project']),
            T('agent-bridge', 'Portable Agent Bridge', 'Import and export portable OpenClaw (SOUL.md, USER.md, MEMORY.md, HEARTBEAT.md, skills/*/SKILL.md) and Hermes Agent bundles under RankHub governance, generate secret-free BYO-AI MCP client connection configs, and certify session readiness. Durable constitution and SOP changes always queue for owner approval.', ['project']),
          ] : []),
        ],
      },
      ...(config.harness?.worklog ? [{
        title: 'AI work log & working memory',
        tools: [
          T('worklog', 'AI Work Log', 'The append-only record of what AIs did in this workspace: recent activity, full-text search, the per-role cost rollup, and the tamper-evident verification export (hash chain + signed daily checkpoint).', ['project']),
          T('activity-search', 'AI Activity Search', 'Full-text search over work-log summaries and working notes.', ['project']),
          T('activity-verify', 'AI Activity Verify', 'Export the work-log entries and signed checkpoint so an outsider can recompute the hash chain and verify the checkpoint signature.', ['project']),
          T('verify-outcomes', 'AI Outcome Verification', 'Owner/admin only. Stage 2 (V113): re-read the records recent work-log entries claimed to affect and append a NEW chained verification entry per entry with the populated verified list — originals are never modified. Outcomes: confirmed, contradicted, unverifiable.', ['project']),
          T('chain-anchor', 'AI Chain Anchor', 'Owner/admin only. Attest pre-fix work-log entries (hashed over in-memory values before the 2026-12-15 storage-round-trip fix) in a signed-in-chain anchor entry so the full chain verifies with the legacy segment disclosed.', ['project']),
          T('memory-list', 'Working Memory — List', 'List the AI working notes for a project (digests only).', ['project']),
          T('memory-get', 'Working Memory — Get', 'Read one working note in full.', ['project']),
          T('memory-update', 'Working Memory — Update', 'Create or edit a working note. Snapshot-first: the prior revision is preserved; restore never rewrites history. Durable rules and canonical records are refused here.', ['project']),
          T('memory-restore', 'Working Memory — Restore', 'Restore a working note from a revision snapshot; restore creates a new revision.', ['project']),
        ],
      }] : []),
      ...(config.harness?.spine ? [{
        title: 'One context — the event spine',
        tools: [
          T('event-spine', 'Event Spine — One Job Context', 'G-09: the single event log every surface of a job shares — voice intake, job created/moved, dispatch, estimate, invoice — instead of isolated automations. Read (default) assembles ONE context for a job (job_id or stream_key): folded current state, actors, per-type counts, the work-log chain anchor, and the events in order. action=list returns raw events; action=append (run=true) appends one event (event_type, payload with an optional state patch, correlation_id, causation_id). Lifecycle events from the wired surfaces land automatically while HARNESS_SPINE is on.', ['project']),
        ],
      }] : []),
      ...(config.harness?.policy ? [{
        title: 'Policy & approvals',
        tools: [
          T('policy', 'AI Policy', 'The workspace AI policy the deterministic gateway enforces: action tiers, the sends rule, the approval threshold, per-role monthly budgets (80% warn / 100% pause) and run-envelope defaults. Read is owner/admin only. A change is Tier 3: run=true with action=update queues it for the owner — it never applies on a key\'s say-so.', ['project']),
          T('approvals', 'AI Approvals', 'The owner approval queue: Tier 3 calls the gateway held (sends, payments, deletes, access changes, above-threshold writes) with the facts the owner decides on. Owner/admin only; approve executes the stored call exactly once through the same dispatch, and a key can never approve its own queued action.', ['project']),
        ],
      }] : []),
      ...(config.harness?.sops ? [{
        title: 'SOP library',
        tools: [
          T('sop-list', 'SOP Library — List', 'The project\u2019s procedures (the binder): name + description metadata only — bodies load on demand through sop-get. Includes each SOP\u2019s load count and curation state.', ['project']),
          T('sop-get', 'SOP Library — Load One', 'Load one SOP\u2019s full body by slug, plus only the bundled references the body points to. Every load is counted and stamps the SOP\u2019s last-used time (the curator lifecycle).', ['project', 'slug']),
          T('sop-propose', 'SOP Library — Propose', 'Draft a new SOP or a revision. A durable procedure never goes live on the AI\u2019s own write: the draft files as a Tier 3 proposal in the owner approval queue and publishes only on the owner\u2019s approval.', ['project']),
          T('shift-review', 'Shift Review — SOP Distillation', 'Distil recent AI work-log entries and working notes into draft SOP proposals. Read previews repeatable patterns without writing; run=true files any new patterns as Tier 3 proposals in the owner approval queue (nothing goes live unapproved).', ['project']),
        ],
      }] : []),
      ...(config.harness?.delegate ? [{
        title: 'Delegation',
        tools: [
          T('delegate', 'Delegate a Run', 'Hand off a bounded job: creates a Flows routine run with an explicit scope (project, tool families), a Wave 3 budget envelope, and an initializer checklist where every item carries its definition of done. One active run per project. Read (no run) lists or fetches runs.', ['project']),
          T('delegate-progress', 'Delegated Run — Progress', 'The worker path for a delegated run: action=progress updates one checklist item (with evidence), action=wait parks the run on a dispatcher-held wait up to the envelope maximum, action=complete finishes it — gated by the checklist and, for over-threshold runs, a passing evaluator verdict.', ['project']),
          T('delegate-evaluate', 'Delegated Run — Evaluate', 'The evaluator run: read-only. Checks the run\u2019s actual records (items done, evidence present, the work log) against the definitions of done and records a pass/fail verdict. An over-threshold run cannot complete without a pass.', ['project']),
        ],
      }] : []),
      ...(config.harness?.brain ? [{
        title: 'The Brain — knowledge',
        tools: [
          T('brain-search', 'Brain — Search', 'Search the business\u2019s Brain: ranked chunks with provenance (source, external id, source date, locator). Tier 0 read. Only current, non-quarantined knowledge of this workspace is ever returned.', ['project', 'query']),
          T('brain-get', 'Brain — Get Document', 'Read one Brain document just-in-time: its chunks with provenance. Tier 0 read; a document id from another workspace resolves to nothing.', ['project', 'document_id']),
          T('brain-ingest', 'Brain — Ingest', 'Copy a connected source\u2019s files into the Brain. Default action returns the manifest (files, sizes, estimated cost, quota) — nothing runs. action=run with confirm=true starts the async ingest inside a run envelope (Tier 2 in-envelope; a broad ingest without one queues for the owner). Credential-looking files are quarantined, never indexed.', ['project', 'source_id']),
          T('brain-connect', 'Brain — Connect Source', 'Connect a knowledge source (Google Drive read-only, uploads, RankHub records, video). Tier 3: connecting is the owner\u2019s consent act — an API key\u2019s call queues for the owner; the handler runs only for an owner session or an approved execution.', ['project']),
          T('brain', 'Brain — Manage', 'Read the Brain: sources, documents, collisions, ingest jobs, usage vs quota. Owner actions ride the same tool: action=pin rules a collision (pin-authoritative), action=revoke disables a source immediately (Tier 3).', ['project']),
          T('brain-learn', 'Brain — /learn', 'Point at a source and say learn this: action=document drafts a procedure from an ingested Brain document; action=video compiles one from a video\u2019s transcript with timestamp-range citations. The draft files in the owner approval queue with full provenance — nothing goes live on the AI\u2019s write.', ['project']),
          T('brain-constitution', 'Brain — Seed Constitution', 'Propose constitution content from a Brain document (a price sheet seeds price anchors). Filed as an owner approval; the constitution changes only when the owner confirms.', ['project', 'document_id']),
          ...(config.brainVaultSync ? [
            T('brain-vault', 'Brain — Vault Sync', 'Sync this project\u2019s Brain with a device vault: action=manifest returns the hash manifest only; action=pull returns the manifest plus every current document as an .md file (front matter + verbatim body) whose sha256 the manifest carries; action=materialize (run=true) writes the vault to disk server-side; action=sync is the delta pull (send the device manifest\u2019s known entries — only changed files transfer); action=push (run=true, Tier 2) lands device edits as new document versions, base-hash conflict-checked so a stale edit never overwrites. Tier 1 read-class for pull/sync, rate-limited 10/day/workspace. Only this project\u2019s current documents ever ship — quarantined and superseded knowledge never leaves.', ['project']),
          ] : []),
        ],
      }] : []),
      ...(config.harness?.customTools ? [{
        title: 'Custom tools',
        tools: [
          T('custom-tools', 'Custom Tools', 'The workspace\u2019s own tools (custom/<slug>): tools the shop built for its wall, governed like native ones — endpoint kind (define with an "endpoint" object; the shop hosts the code, RankHub calls it with a signed envelope) and, when HARNESS_CUSTOM_CODE is on, code kind (define with kind:"code" and a "code" object {source, runtime:"node", secret_refs:[names]}; the JavaScript runs in a sandbox with no network, no filesystem, no environment and no modules — only its input, its named secrets and log()). Read lists them with status, version, health and month calls. Writes ride actions: define / update (a new draft version) / validate / test-run (execute a DRAFT version on fixture input inside the call\u2019s project — no activation, no spend, no side effects beyond the sandbox; the outcome records on the version) / bundle (Phase 6.3: assemble the gate bundle for a draft version — the validate output, its recorded test-runs as fixtures and a diff against the serving version — optionally attached to a factory work item; queueing the activation auto-attaches the newest open bundle to the approval, and bundle-attach pairs one explicitly) / bundles (read gate bundles) / file-outcome (after activation, file the smoke outcome — read from the work log for both transports, REST and MCP) / set-secret (sealed by reference name, never read back) / grant / activate (Tier 3 — queues for the owner on the content-hashed version; the author can never approve their own) / rollback (Tier 1, previously approved versions only) / pause / resume / kill / kill-all. A custom tool is called as its own tool: custom/<slug>.', ['project']),
        ],
      }] : []),
      ...(config.harness?.verticalPacks ? [{
        title: 'Vertical packs',
        tools: [
          T('vertical-pack', 'Vertical Pack', 'Stage 9 vertical packs: a trade\x27s starting structure — constitution defaults with money anchors as explicit OWNER BLANKS, a governed role pack, draft SOP templates and a Brain seed of categories only. list reads the registry; apply (owner session only, API keys refused) installs the pack as drafts into your workspace or your rehearsal tenant.', ['project']),
        ],
      }] : []),
      ...(config.harness?.seats ? [{
        title: 'Seats',
        tools: [
          T('rehearsal', 'Tenant Rehearsal', 'Stage 4 dress rehearsal (V140/V292): spin up a real fresh tenant workspace marked as a rehearsal, read its readiness checklist (constitution, seats, bound keys, Brain sources, packages) from its real state, and tear it down (keys revoked, record kept). Owner session only; creator-only visibility.', ['project']),
          T('seats', 'Seat Profiles', 'Per-seat harness shape: one profile per workspace member login — default project/role, a brief scaffolding-profile name + preference note, a toolkit posture that can only NARROW what the seat\u2019s keys grant (dispatch intersects key allowlist and posture; a posture past the seat\u2019s ceiling is refused and logged), SOP/Brain collection visibility enforced by absence, and an internal-only theme. Read lists seats with profiles and bound keys. Writes ride actions: save (owner/admin any seat, a seat its own) / bind-key / unbind-key (owner/admin; the binding rides the key\u2019s scopes JSON as seat:<user_id>).', ['project']),
        ],
      }] : []),
      ...(config.harness?.fieldCapture ? [{
        title: 'Field capture',
        tools: [
          T('field-capture', 'Field Capture Sync', 'Stage 6 offline-first field capture (V67): a crew device syncs photos, notes, and SMS lead threads it captured offline, each with a device-minted client_uuid; photos land through the existing photo path, notes in the Job Log, SMS threads become Needs Bid lead jobs; the capture ledger makes every uuid exactly-once and receipts carry a Spanish summary for crew devices.', ['project']),
        ],
      }] : []),
      ...(config.harness?.moneyOut || config.harness?.detectors ? [{
        title: 'Operations & money-out',
        tools: [
          ...(config.harness?.moneyOut ? [
            T('payouts', 'Money-Out Instructions', 'Stage 7 money-out rails (V74): payout instructions with a Tier-3 create, the duplicate-bill blocker, and the payables calendar / cash-out forecast. v1 connects no payment rail — execution refuses rail_not_connected and no money moves.', ['project']),
          ] : []),
          ...(config.harness?.detectors ? [
            T('detectors', 'Detector Suite', 'Stage 7 named detectors (V76): stale Needs Bid, aging draft estimates, old open A/R, expiring approvals, Brain conflicts, duplicate payouts — findings with one-tap fix calls; detectors report, they never fix.', ['project']),
          ] : []),
        ],
      }] : []),
      ...(config.siteHarness?.enabled ? [{
        title: 'Site Harness',
        tools: [
          T('site-models', 'Site Models', 'List the Universal Site Harness registry: every harnessed site with model version, tier and operation counts, read live from the Site Harness gateway. RankHub never holds site credentials.', []),
          T('site-operations', 'Site Operations', 'Inspect one harnessed site-model: every operation with method, path, functional group, evidence class and callability. Pass params.site.', []),
          T('site-execute', 'Site Execute — read ops', 'Execute one in-scope READ operation of a harnessed site through the Site Harness gateway (action=execute, run=true; params.site + params.operation_id). The gateway enforces its scoped key: out-of-scope is refused 403, unverified operations 409, and every attempt is audit-logged there.', []),
        ],
      }] : []),
      ...(config.flows?.routinesEnabled ? [{
        title: 'Standing routines',
        tools: [
          T('routines', 'Routines Inbox & Preflight', 'Standing scan routines and the Routines Inbox for a project: read lists unread/acked/done findings, catalog metadata, and deterministic preflight readiness; writes (run=true) support action=preflight, action=scan (routine_key optional), action=ack / action=done / action=reopen (finding_id), and action=reply-task (finding_id + reply_text -> creates a linked CRM follow-up task and marks the finding). Scans never send or mutate customer records.', ['project']),
        ],
      }] : []),
      ...(config.liveEdit ? [{
        title: 'Live Edit',
        tools: [
          T('live-edit', 'Live Edit — Annotations', 'The owner\'s visual annotations from the Live Edit panel (LIVE_EDIT, migration 941): marks drawn on a live app page, each pinned to the element it concerns (selector path + mark geometry), with the owner\'s words and a screenshot. Reads: listannotations (status filter: draft, sent, in_progress, done) and getannotation (screenshot included). Write: resolveannotation (run=true, Tier 2) moves one to in_progress or done with a resolution_note once the fix is implemented. The CSS overrides themselves are owner-session only — no API key can write CSS that renders for every visitor.', ['project']),
        ],
      }] : []),
      {
        title: 'Launch funnel',
        tools: [
          T('activation-funnel', 'Activation Funnel', 'The hosted activation funnel (Referral pilot Phase A, migration 943): first-occurrence stamps per workspace — signup (workspace created), first_file (first file ingested into the Brain), first_run (first Flows execution recorded), paid (first successful subscription payment). Read-only (Tier 0). Actions: scoreboard (default: per-event totals + the most recent workspaces with their stamps; params.limit) and funnel (one workspace, params.workspace_id). Platform-level data: only the platform workspace (id 1) or an owner browser session may read it; any other workspace gets an empty answer, never another tenant\'s rows.', []),
        ],
      },
    ],
  }] : []),
  ...(config.dataRouter ? [{
    key: 'datarouter',
    app: 'seo',
    title: 'Data Router',
    tagline: 'One-call market truth: competitor ads, SEO state, AI visibility and local competitors, assembled into a Business Diagnosis.',
    sections: [
      {
        title: 'Data Router',
        tools: [
          T('competitor-ads', 'Competitor Ads', 'Active Meta ads for a page or search term, from the official Ad Library route (Firecrawl scrape of the public library as fallback): advertiser, copy, start dates, landing domains.', ['keyword', 'competitors'], { source: 'Meta Ad Library' }),
          T('seo-state', 'SEO State', 'One call: keyword rankings and volume for the project keyword set, the backlink summary, and the Google Business Profile snapshot, assembled into a per-business scorecard.', ['domain', 'keyword', 'location'], { source: 'DataForSEO Labs + Backlinks + Business Data' }),
          T('aeo-check', 'AEO Check', 'Whether AI answers cite this brand for the fixed prompt panel, and which brands and sources they cite instead (DataForSEO LLM Mentions).', ['domain', 'keyword', 'location'], { source: 'DataForSEO LLM Mentions' }),
          T('local-business-search', 'Local Business Search', 'Businesses in a category and town with rating, review count, phone and website — the prospecting pull, with this business located in the results.', ['keyword', 'location'], { source: 'DataForSEO Business Data' }),
          T('business-diagnosis', 'Business Diagnosis', 'All four Data Router pulls for one business in one shared pack: identity, SEO state, AEO state, competitor ads, local field, and the ranked gaps derived from them.', ['domain', 'keyword', 'location', 'competitors'], { source: 'Data Router (Meta Ad Library + DataForSEO)' }),
        ],
      },
    ],
  }] : []),
  {
    key: 'pr',
    app: 'seo',
    title: 'AI PR',
    tagline: 'Who mentions you, who the machines cite, and who to contact.',
    sections: [
      {
        title: 'AI PR',
        tools: [
          T('dashboard', 'Dashboard', 'Mentions this week, cited domains, open alerts.', ['project'], { source: 'own runs' }),
          T('ai-cited-media', 'AI-Cited Media', 'Domains cited in LLM answers from your prompt-tracking runs.', ['project'], { source: 'own AI runs' }),
          T('contact-search', 'Contact Search', 'Search this project’s saved journalists by name, outlet, domain, topic or list. No third-party directory or guessed addresses.', ['project', 'keyword'], { source: 'Project Media Lists' }),
          T('media-lists', 'Media Lists', 'Your saved outlets and contacts.', ['project'], { source: 'own data' }),
          T('emails', 'Emails', 'Outreach sequences are sent from GoHighLevel.', ['project'], { source: 'GoHighLevel' }),
          T('media-monitoring', 'Media Monitoring', 'Google News results for your brand terms, checked daily.', ['project'], { source: 'DataForSEO News SERP' }),
          T('alerts', 'Alerts & Digests', 'Email digests of new mentions and ranking moves.', ['project'], { source: 'SMTP' }),
        ],
      },
    ],
  },
  {
    key: 'social',
    app: 'seo',
    title: 'Social',
    tagline: 'Queue, publish and measure.',
    sections: [
      {
        title: 'Social',
        tools: [
          T('dashboard', 'Dashboard', 'Scheduled posts and connected pages.', ['project'], { source: 'own data / Meta Graph' }),
          T('planner', 'Planner', 'Social Planner: a month calendar, one compose for several networks with per-network text and previews, CSV bulk scheduling, recurring posts, category queues, RSS drafts, an approval queue, a comments inbox and the statistics each network reports. Networks without a credential stay queued and say what they need.', ['project'], { source: 'own data / Meta Graph / network APIs' }),
          T('ad-manager', 'Ad Manager', 'Meta and Google Search campaign drafts, Facebook lead forms and conversion events back to the ad platforms. Drafts only until an owner presses Send; everything created is paused and nothing here spends.', ['project'], { source: 'Meta Marketing API / Google Ads API' }),
          T('poster', 'Poster', 'Queue and calendar. Publishes via Meta Graph when a page token is set, otherwise keeps drafts.', ['project'], { source: 'Meta Graph' }),
          T('tracker', 'Tracker', 'Compare saved YouTube channel subscribers, views and uploads for your business and competitors. Refresh requires YouTube access. Facebook and Instagram competitor tracking is unavailable.', ['project'], { source: 'YouTube Data API v3' }),
          T('content-insights', 'Content Insights', 'Which of your posts performed.', ['project'], { source: 'Meta Graph' }),
          T('analytics', 'Analytics', 'Audience and reach when connected.', ['project'], { source: 'Meta Graph / GA4' }),
          T('poster-rules', 'Poster rules', 'The publish gate: social posting laws, pre-publish QA and brand content rules, with a draft tester that shows the failing rule ids.', ['project'], { source: 'social-posting-laws + pre-publish-qa' }),
        ],
      },
    ],
  },
  {
    key: 'reports',
    app: 'seo',
    title: 'Reports',
    tagline: 'Pick widgets, share a link, schedule the email.',
    sections: [
      {
        title: 'Reports',
        tools: [
          T('my-reports', 'My Reports', 'Reports you have built.', ['project'], { source: 'own data' }),
          T('create', 'Create', 'Choose widgets per project and produce an HTML report with print-to-PDF styles.', ['project'], { source: 'own data' }),
          T('templates', 'Templates', 'Starting layouts for common report types.', ['project'], { source: 'own data' }),
          T('portfolio-audit', 'Portfolio audit', 'One row per website we run: HTTP, title, meta description, canonical, robots, sitemap, JSON-LD, NAP, HTTPS, load time and a score. Our own fetches, no paid calls.', ['project'], { source: 'own fetches' }),
          T('schedules', 'Schedules', 'Weekly email delivery. Needs SMTP.', ['project'], { source: 'SMTP' }),
          T('discoveries', 'Discoveries', 'Everything we learned from Semrush, DataForSEO, Google and our own sites, with a status per finding. Mirrors docs/DISCOVERIES.md.', ['project'], { source: 'docs/DISCOVERIES.md + own table' }),
        ],
      },
    ],
  },
  {
    key: 'apps',
    app: 'seo',
    title: 'Apps',
    tagline: 'Small tools built on the same data.',
    sections: [
      {
        title: 'Apps',
        tools: [
          T('store', 'Store', 'Our mini-apps: SERP Gap Analyzer, Trending Topics, and connectors.', ['project'], { source: 'own data' }),
          T('my-apps', 'My Apps', 'Apps you have enabled.', ['project'], { source: 'own data' }),
          T('playbook', 'Playbook', 'Start here. The outrank loop step by step (setup, recon, SWOT, gap, plan, execute, measure) with a link to every tool, the tool catalog, the recon and SWOT templates and the rules. Same data as GET /api/playbook.', ['project'], { source: 'data/playbook.json' }),
          T('agents', 'Agents', 'What Wanda, Sunny, Steve Jobs, Paige and the other JARVIS agents do, and which RankHub pages replace or feed them. Read-only.', ['project'], { source: 'docs/KNOWLEDGE-INVENTORY.md' }),
          T('factory', 'App Factory — Idea to Launch', 'The Idea to Launch work records — the ideas pipeline, the build specs and the phases board — over the app\'s own store, so an AI agent with a workspace key can read the work and write back to it over the API and MCP exactly as the app itself does. There is no second store: a record written here is the record the app shows. Actions: listideas, getidea, listspecs, listitems, listpackets, getpacket (reads); createspec, updatespec, createitem, updateitem, launch, filepacket, updatepacket (writes, run=true with a brief receipt). Change packets (Phase 6.4) are the Lane-B surface: a change to a native surface is FILED on a board item — spec delta, patch description, verification plan, evidence — and moves filed → accepted → built → verified under the normal merge/deploy gates; the filing key gains no repo or deploy reach. Board items read back with their packet summary (change_packets: count + open). Launch is the merge point (Dec 24, 2026): an idea\'s launch stage is a GTM campaign in the same lineage — the Launch tile beside this one — created exactly once by the launch action.', ['project'], { source: 'Idea to Launch app records' }),
          ...(config.videoEditor ? [
            T('video-editor', 'Video Editor', 'The in-app video editor: a media bin (uploads in the file pipeline, job photos and job videos), a timeline (video / text / audio tracks, millisecond trims), and an ffmpeg render queue whose MP4s land back in the project files. Captions in v1 are text-track blocks — typed by the owner or an agent — burned in at render; there is no publish action here (posting stays with the Shorts flow). The editor pages are /apps/video-editor (Classic) and /ros/apps/video-editor (ROS) over the same store. Actions: list_projects, get_project, list_media, get_render (reads); create_project, update_project, add_media, set_timeline, queue_render (writes, run=true).', ['project'], { source: 'RankHub database' }),
          ] : []),
          ...(config.gtmHarness ? [
            T('gtm-harness', 'App Factory — Launch (GTM)', 'The Launch stage of the Idea to Launch pipeline — the GTM engine, in the same app and the same record lineage (merged Dec 24, 2026; it lived in Grow before, and grow/gtm-harness still resolves here). An idea launched from the Factory (apps/factory, action launch) arrives as a campaign carrying its idea/spec lineage; the campaign runs Dobson\'s five layers (Foundation → Data → Orchestration → Activation → Measurement) as stages with HARD gates — a layer\'s steps cannot be completed until the layer above passes, and an owner override needs a reason and is logged. Campaigns link to a CRM pipeline and to real jobs on the Field board. Tools that work: the 90-day coverage calculator (cover the whole market every 90 days), the ICP builder (fields → the playbook offer line), and the per-campaign Signal × Role Matrix. Actions: create-campaign (accepts factory_idea_id / factory_spec_id), seed-launch (pre-loads "Finish RankHub — HarnessBiz Launch"), toggle-item, override-gate, save-icp, save-signal, delete-signal, link-pipeline, set-status, create-job. The Classic twin of /ros/grow/gtm-harness over src/gtm/store.js.', ['project'], { source: 'RankHub database' }),
          ] : []),
        ],
      },
    ],
  },
  {
    key: 'crm',
    app: 'crm',
    title: 'CRM',
    tagline: 'Contacts, companies, opportunities, tasks and forms for each project, laid out the way GoHighLevel users expect. Our own records; nothing is sent.',
    sections: [
      {
        title: 'Launchpad',
        tools: [
          T('launchpad', 'Launchpad', 'Setup guide for this project: foundational setup, sales and conversations, website and money. Every step is checked against real records.', ['project'], { source: 'own records' }),
        ],
      },
      {
        title: 'Dashboard',
        tools: [
          T('dashboard', 'Dashboard', 'The CRM at a glance for the chosen window, with widgets you add, remove and reorder and a pipeline filter: key numbers, stages distribution, opportunity status and value, conversion rate, funnel, tasks, manual actions, lead sources, sales efficiency, appointments, reviews and money owed.', ['project', 'range'], { source: 'own CRM records' }),
        ],
      },
      {
        title: 'Conversations',
        tools: [
          T('conversations', 'Conversations', 'One inbox per project: SMS and email threads per contact, drafts, internal notes, assignment, unread and starred, snippets, consent records and a contact panel. Sending is off; drafts stay drafts.', ['project'], { source: 'own CRM records' }),
          // Crawl batch 7 (2026-12-20): standalone pages never registered; their API schema links 404'd. Registered now.
          T('notifications', 'Notifications', 'Everything the workspace raised for you in-app: job, money and system notices with read state, and your per-kind email preferences.', ['project'], { source: 'own CRM records' }),
          T('email-settings', 'Email settings', 'The project mailbox: connection state, DNS checks and the sending identity CRM email goes out under.', ['project'], { source: 'own CRM records' }),
        ],
      },
      {
        title: 'Calendars',
        tools: [
          T('calendars', 'Calendars', 'Calendars with opening hours, buffers and minimum notice, a public booking page with real open times, and every appointment with its status, video links and guests. Nothing is emailed; a connected Outlook or iCloud calendar is read and written only after its owner connects it.', ['project'], { source: 'own CRM records' }),
          // GHL parity W3.1 (2026-11-07)
          T('calendar-tools', 'Calendar tools', 'Workspace calendar settings (primary calendar, contacts from bookings, workflow triggers, conflict checks), the confirmation, reschedule, cancel and reminder messages of each calendar, embed codes, a troubleshooter that explains why a time cannot be booked, the calendar activity log, and deleted calendars you can restore.', ['project'], { source: 'own CRM records' }),
          T('calendar-setup', 'Services, rooms & rentals', 'The service menu with staff and add-ons, rooms and equipment that two bookings cannot share, fixed-date events with seats, nightly rentals, and your connected Outlook or iCloud calendar.', ['project'], { source: 'own CRM records' }),
        ],
      },
      {
        title: 'Contacts',
        tools: [
          T('contacts', 'Contacts', 'Every lead and customer for this project: smart lists, bulk actions, tags, notes, custom fields, CSV import with preview and a formula-safe export.', ['project'], { source: 'own CRM records' }),
          T('companies', 'Companies', 'Businesses your contacts work for: one record per company with its contacts, website, phone and address.', ['project'], { source: 'own CRM records' }),
          T('custom-fields', 'Custom Fields', 'Your own fields on contacts, opportunities and companies, plus custom values (merge fields such as {{custom.office_phone}}), tags and lost reasons.', ['project'], { source: 'own CRM records' }),
          T('tasks', 'Tasks', 'Tasks per contact with due dates and assignees. The background worker flags them when due; no SMS or email is sent.', ['project'], { source: 'own CRM records + job queue' }),
          T('objects', 'Custom Objects', 'Your own record types (a property, a vehicle, a warranty) with their own fields, list and detail views, and links from each record to contacts, opportunities and companies.', ['project'], { source: 'own CRM records' }),
        ],
      },
      {
        title: 'Opportunities',
        tools: [
          T('opportunities', 'Opportunities', 'Deals by stage with count and value per stage, a forecast, pipelines and stages, bulk moves and lost reasons. Moves are checked so two people cannot overwrite each other.', ['project'], { source: 'own CRM records' }),
          // Crawl batch 7 (2026-12-20): standalone page never registered; its API schema link 404'd. Registered now.
          T('lsa', 'Google LSA leads', 'Google Local Services leads that arrived by email: the caller, the service, the location and the charge state, matched to contacts where they fit.', ['project'], { source: 'Google Local Services lead emails' }),
        ],
      },
      {
        title: 'Payments',
        tools: [
          T('payments', 'Payments', 'Invoices, estimates (with a customer accept link), estimate templates (start from one, cycle Prev/Next, save any estimate as a template), scope of work built from the lines and the spec library, products and recorded payments. Integer-cent math, numbering and a frozen copy once sent. Online payment is off; staff record checks, cash and card-terminal payments.', ['project'], { source: 'own CRM records' }),
        ],
      },
      {
        title: 'Marketing',
        tools: [
          T('trigger-links', 'Trigger Links', 'Tracked links for messages: each contact gets a personal address; a click is counted, can add a tag and can start a workflow, then lands on your page.', ['project'], { source: 'own CRM records' }),
          T('bulk-sms', 'Bulk SMS', 'One text to a smart list or chosen contacts, now or at a set time, released in batches. Every recipient goes through the normal consent check and stays a draft while SMS sending is off.', ['project'], { source: 'own CRM records' }),
          T('campaigns', 'Campaigns', 'Email and SMS campaigns built from a smart list: preview who is eligible (consent for that exact address, not suppressed), then freeze the audience into one draft per contact. Nothing is sent.', ['project'], { source: 'own CRM records' }),
          // GHL parity lane 12 (2026-10-19)
          T('email-health', 'Email deliverability', 'Bounce rate and the pause it can trigger, sending domains with the DNS records to add and a check that reads DNS, a warmup ramp for a new domain, bounces, the do-not-email list, and address checks before you send.', ['project'], { source: 'own CRM records' }),
          // GHL parity W2.2 (2026-11-07)
          T('email-delivery', 'Email delivery', 'Your own sending providers (custom SMTP, or Mailgun when the server allows it) tried in order with failover, the unsubscribe page style, a test email to yourself, a spam and authentication risk check, and the scheduled address re-check.', ['project'], { source: 'own CRM records' }),
          T('email-sequences', 'Email sequences', 'Plain-text email sequences with waits between steps that stop the moment the contact replies. One sequence per contact; every email goes through the same consent, quiet-hours and sending gates.', ['project'], { source: 'own CRM records' }),
          T('email-library', 'Email library', 'Nested folders for templates, campaigns and sequences, import an email from pasted HTML or a web address, and share a template by link or copy it to other projects.', ['project'], { source: 'own CRM records' }),
          // GHL parity W2.3 (2026-11-07)
          T('email-stats', 'Email statistics', 'One campaign at a glance: sends, opens and clicks by day, clicks per link, the contacts behind every number, payments that followed a click, and tags for people who opened or clicked.', ['project'], { source: 'own CRM records' }),
          T('email-trust', 'Sender and compliance', 'Recipient domains you never mail, confirming a From address by link, who wins when several From names exist, a sending domain per kind of email, topics a contact can opt out of one by one, and signed events from your mail provider.', ['project'], { source: 'own CRM records' }),
          T('email-system', 'System emails and blocks', 'Reword the system emails (password reset, verification, invitation, change code) while the security wording stays, and keep a library of email blocks to reuse.', ['project'], { source: 'own CRM records' }),
          T('email-reputation', 'Sending reputation', 'Whether anything is slowing or blocking your email, with what to do about it; blocklist and header checks from public DNS; Google Postmaster Tools when the server allows it.', ['project'], { source: 'own CRM records and public DNS' }),
          // GHL parity W2.4 (2026-11-07)
          T('whatsapp-templates', 'WhatsApp templates', 'Write, check, submit and clone WhatsApp message templates (variables, buttons, a tracked-link button, an opt-out button), send an approved template at a set date and time, send media with captions, reply buttons, lists, locations and contact cards, forms as WhatsApp Flows, and message people who only have a WhatsApp username.', ['project'], { source: 'own CRM records' }),
          T('social-dm', 'Social messages', 'Facebook Messenger and Instagram direct messages in one list, replies with saved quick-reply buttons, and a note when the 24-hour reply window Meta enforces has closed.', ['project'], { source: 'own CRM records' }),
          T('sender-setup', 'Sender setup', 'Create the sending-domain DNS records at Cloudflare instead of copying them by hand, and add your opt-out line and sender name to texts.', ['project'], { source: 'own CRM records' }),
          T('email-dashboard', 'Email dashboard', 'Bulk campaigns, workflow emails, sequences and one-to-one email in one view with a source filter, a date range, the top emails, a CSV download, and the payments that followed an email.', ['project'], { source: 'own CRM records' }),
          T('brand-boards', 'Brand Boards', 'Design kits (logo, colours, fonts, button shape) that style the emails you build here, and the brand voice AI drafts follow. Readable and writable through the API as design kits.', ['project'], { source: 'own CRM records' }),
          T('countdown-timers', 'Countdown Timers', 'Saved timers (a fixed date, time from first view, or a daily or weekly repeat) drawn as a ticking image for emails and a script for pages. One timer, one answer, in both places.', ['project'], { source: 'own CRM records' }),
          T('affiliates', 'Affiliate Manager', 'Affiliate programs paid per sale or per lead, tracked links, the leads each affiliate sent, a commission ledger with approve, deny and net terms, and payouts you record after paying outside RankHub.', ['project'], { source: 'own CRM records' }),
          ...(config.crm.mediaLibrary ? [T('media-library', 'Media library', 'Images, video, audio, documents and fonts in one library per project, uploaded here or through the API. Share chosen files on a link you can turn off in one click, and let clients send files back to an inbox you review. A client upload starts no workflow and creates no contact.', ['project'], { source: 'own CRM records' })] : []), // GHL parity W5.6 (CRM_MEDIA_LIBRARY)
          // G-15 (2026-12-27): the document library under its CRM key — the same handler and the
          // same records as office/documents (callers and the harness brief cite crm/documents).
          // Read: q searches title and content. Writes are POST actions: create (title),
          // create-from-template (template_id, title) and delete (id, archives the document).
          // Open one document in office/document to edit it.
          T('documents', 'Documents', 'The document library for this project — the same library as Office documents, under the CRM key callers cite. Read: q searches titles and content; the reply lists the documents and the template shelf. Writes are POST actions: create (title) starts a blank document, create-from-template (template_id, title) starts one from the shelf, delete (id) archives one. Open a document in office/document to edit it.', ['project'], { source: 'own CRM records' }),
          ...(config.crm.projectLists ? [T('project-lists', 'Project Lists', 'Boards of work items for one body of work (a roof tear-off, a month of open houses): four columns, one-tap moves, an owner and a due date on each card, and a first screen of what is assigned to you. Team only; nothing is sent.', ['project'], { source: 'own CRM records' })] : []), // GHL parity W10.9 D-A1-063, CRM_PROJECT_LISTS
          ...(config.crm.events ? [T('events', 'Events', 'Event pages with a free sign-up, a schedule, speakers and notices, a public address you can frame on another site, and the sign-ups in one list. Free tickets only: paid tickets and refunds are not built.', ['project'], { source: 'own CRM records' })] : []), // GHL parity W8.6 D-A5-103 (CRM_EVENTS)
        ],
      },
      {
        title: 'Automation',
        tools: [
          T('workflows', 'Workflows', 'Trigger-and-action workflows on the RankHub job queue: versions, waits, if/else, enrollment history, execution logs and a test that changes nothing. Messaging steps draft only; webhooks, SMS, email and AI steps stay blocked until approved.', ['project'], { source: 'own CRM records + job queue' }),
          ...(config.crm.workflowMap ? [T('workflow-map', 'Workflow map', 'Every workflow in one map with the workflows it adds contacts to or removes them from, and broken links to a workflow that no longer exists. Read only: search matches workflow names, status filters published, draft or paused, linked=1 keeps only workflows with links, and focus centres the map on one workflow.', ['project'], { source: 'own CRM records' })] : []), // W4.7 lane H D-A3-023 (CRM_WORKFLOW_MAP)
          ...(config.crm.bulkJobs ? [T('bulk-jobs', 'Bulk jobs', 'Add a list of contacts to a published workflow now, at a set time, or a few at a time (a drip). Read: status filters the job list (scheduled, running, paused, done, cancelled, failed) and job=<id> adds that job\'s skipped and failed contacts with their reasons. Writes are POST actions, owner or admin only: create-job takes workflow_id plus a smart list (list_id) or chosen contacts (contact_ids), an optional name, batch_size, mode=drip with interval_minutes, and a start_at time (or start_local in the workspace time zone); pause-job, resume-job and cancel-job each take job_id. Contacts already added stay added when a job is cancelled.', ['project'], { source: 'own CRM records' })] : []), // W4.7 lane H D-A3-093/095/096 (CRM_BULK_JOBS)
        ],
      },
      {
        title: 'AI Employee',
        tools: [
          T('ai-employee', 'AI Employee', 'Conversation AI that suggests or sends replies through the normal send rules, a knowledge base, Agent Studio agents with a short list of safe tools, Reviews AI reply drafts, Voice AI agents (telephony adapter pending), Ask AI over this workspace, AI Studio drafts, Workflow AI, and per-workspace usage with a plan and cap. Off until an owner turns it on.', ['project'], { source: 'own CRM records + the connected model' }),
        ],
      },
      {
        title: 'Sites',
        tools: [
          T('forms', 'Forms', 'Public forms and multi-step surveys with conditional questions and scoring. One submission creates or matches the contact, a task and (optionally) one opportunity, exactly once.', ['project'], { source: 'own CRM records' }),
          T('sites', 'Funnels and websites', 'Build funnels, websites, blogs, stores and webinar pages from sections you arrange, with your own forms, countdown timers and split tests. Pages stay drafts until an owner or admin publishes; views, clicks and leads are counted from your own page logs.', ['project'], { source: 'own CRM records + own page logs', aka: 'Funnels, Websites, Blogs, Stores, Webinars, Analytics, Domains' }),
          T('site-builder', 'Page builder', 'Edit one page (or one split-test variation) as sections, columns and elements, with a live draft preview.', ['project'], { source: 'own CRM records' }),
          T('qr-codes', 'QR Codes', 'QR codes for any address (yard signs, trucks, flyers), drawn in the browser, with optional scan counting through a trigger link.', ['project'], { source: 'own CRM records' }),
          T('url-redirects', 'URL Redirects', "The project website's redirect list: export Apache/Nginx rules or CSV, then check live that each old address really redirects (GET requests only).", ['project'], { source: 'own CRM records + GET checks' }),
        ],
      },
      {
        title: 'Reputation',
        tools: [
          T('reputation', 'Reputation', 'Review requests drafted after each job (delay, reminders, daily limit), reviews recorded by hand or CSV, reply drafts an owner approves, and an embeddable review widget. Nothing is sent or posted.', ['project'], { source: 'own CRM records' }),
        ],
      },
      {
        title: 'Memberships',
        tools: [
          T('memberships', 'Memberships', 'Courses with sections, lessons, drip schedules, quizzes and assignments; offers that grant them; a private member portal; community groups with channels, posts, moderation and a leaderboard; certificates and badges. Nothing is charged or sent.', ['project'], { source: 'own CRM records' }),
        ],
      },
      {
        title: 'Phone',
        tools: [
          T('phone', 'Phone', 'Business numbers, texts and WhatsApp in the inbox, calls with recording details and voicemail, phone menus (IVR), call forwarding, missed-call text-back and carrier registration status. Off until a Twilio connection and the workspace switches exist: texts stay drafts and no call is placed.', ['project'], { source: 'own CRM records' }),
          // GHL parity W2.5 (2026-11-07)
          T('channels', 'Channel setup', 'Buy a domain or move one in, check where a domain points, check a phone number or email address before the first message, caller name and risk on inbound calls, default phone preferences for new numbers, a guided port-in, moving a number to another project or sub-account, and filing the A2P brand and campaign. Every paid or filing step is off until its server switch and connection exist, and needs a typed confirm.', ['project'], { source: 'own CRM records' }),
        ],
      },
      {
        title: 'Reporting',
        tools: [
          T('call-report', 'Call report', 'Calls people logged, counted by direction, outcome and caller, with the list, chosen columns and a CSV download. Counts logged calls only: no phone system is connected, so there are no recordings.', ['project', 'range'], { source: 'own CRM records' }),
          T('ads-report', 'Ad reports', 'Google Ads and Meta campaign spend, clicks, conversions and cost per lead from numbers synced by an owner, with the tracking template that ties leads to campaigns. Switched off until the ad account keys exist.', ['project', 'range'], { source: 'own CRM records + ad accounts when connected' }),
          ...(config.crm.messagingAnalytics ? [T('messaging-analytics', 'Messaging analytics', 'Email and text sent, delivered and failed by day, with delivery and error rates. Counts our own sent messages only; a text counts as delivered when the carrier reports it.', ['project', 'range'], { source: 'own CRM records' })] : []),
          T('dashboard-widgets', 'Dashboard widgets', 'Build your own Dashboard widgets: tables with any custom field as a column, and metrics (count, sum, average, lowest, highest) over contacts, opportunities or a custom object, split by a dropdown field. Copy a widget to change it without rebuilding.', ['project'], { source: 'own CRM records' }),
          T('dashboards', 'Dashboards', 'Several named dashboards, each with its own widgets, who may open, edit or export it, a time zone, sticky notes, titles, text boxes, images and embedded pages, and a filter, chart, theme and trend direction on each widget.', ['project'], { source: 'own CRM records' }),
          T('attribution', 'Attribution', 'Where leads come from: first-touch and latest-touch channel (UTM source, referring site or direct) with leads, opportunities, won deals and won value, plus submissions per form and survey.', ['project', 'range'], { source: 'own CRM records' }),
          T('leads', 'Lead Tracking', 'Measured leads, counted as they are captured: every lead the instant estimator, the booking pages and the AI Receptionist lands, classified by source (Google organic, Google Business Profile, directory, referral, direct, receptionist call) and by town, over 7, 30 or 90 days, with each lead\u2019s working status (new, contacted, booked, lost). Acme Roofing also sees its measured count beside the pre-tracking baseline. Capture runs only while CRM_LEAD_TRACKING=1 and never blocks a submission, booking or call.', ['project'], { source: 'own lead records (migration 530)' }),
          T('appointment-report', 'Appointment report', 'Booked, confirmed, showed, no-show and cancelled appointments by calendar and by the person who goes, the most booked days and sources, and the appointment list, for a date range or custom dates. Counts of your own booking rows; nothing is estimated.', ['project', 'range'], { source: 'own CRM records' }),
        ],
      },
    ],
  },
  {
    key: 'field',
    app: 'field',
    title: 'Jobs',
    tagline: 'Jobs, bids, costs and customers for each project. Same columns as the Roofing Books sheet; every change is in the Job Log.',
    // BQ-14 (r11 platform, 2026-10-05): the Jobs tools grouped like the field apps (Jobs, Photos, Sales, Money,
    // Resources, Integrations, Settings). Every URL is /field/<slug> as before; only the menu grouping changed.
    // Phone More sheet groups follow these sections (src/ui/mobile-nav.js). A new Jobs tool goes in one section.
    sections: [
      {
        title: 'Jobs',
        tools: [
          // ---- r11-jobs ----
          T('home', 'Jobs Home', "Switch between Manager, Production Manager and Field Tech layouts, saved for your login in each project. The Field Tech view puts assigned open jobs, today's plan, job scope, checklists, notes, photos and timers first. The other views focus on team/job progress, dispatch, leads and—when your account allows it—money. Switching views does not change your role or access.", ['project'], { source: 'own job, CRM and photo records' }),
          // ---- end r11-jobs ----
          T('board', 'Job Board', 'Every job by status, from Needs Bid to Paid. Drag a card or use Move; moves are checked so two devices cannot overwrite each other.', ['project'], { source: 'own job records' }),
          T('job', 'Job', 'One job: overview (Master List fields), bid options, costing, payables, receivables and the Job Log.', ['project'], { source: 'own job records' }),
          T('measure', 'Measure', 'Roof measurement on KyFromAbove 3-inch imagery: draw each roof plane, tag every edge (eave, rake, ridge, hip, valley, flashing), pitch per facet from the state LiDAR or by hand, live totals with area by pitch and a waste table, typed totals for roofs outside Kentucky, and a two-page report PDF (UNVERIFIED until the accuracy gate passes). Open it from a job.', ['project'], { source: 'KyFromAbove imagery + own records' }),
          T('plan', 'Plan takeoff', 'Open a plan PDF from a job, set the page scale, draw lengths, areas and counts, get totals by subject and a CSV. Plan takeoff from PDF, never a roof measure.', ['project'], { source: 'own job records' }),
          T('customers', 'Customers', 'Customers with job count, first and last job, payments received and billed, from the CRM contacts and their jobs.', ['project'], { source: 'own CRM + job records' }),
          T('search', 'Search', 'One search box across contacts (name, phone, email, address), jobs (Job ID, address, description, customer) and tasks. An exact Job ID comes first.', ['project'], { source: 'own CRM + job records' }),
          T('calendar', 'Calendar', 'Month, week and agenda calendar of appointments, tasks with a due date, job dates (build start, material delivery and the rest) and crew dispatch when work orders are installed. Filter by teammate or crew, a colour per person or crew, visible hours, print, and a read-only feed link for Google Calendar, Outlook or iPhone. Plan a crew route for untimed, geocoded job stops with a free straight-line estimate and an ordered Google Maps handoff. Two-way Google sync is parked until the calendar permission is approved.', ['project'], { source: 'own CRM + job records' }),
          T('dispatch', 'Dispatch Calendar', 'Who is where, on a day, week, month or list calendar: appointments, crew time entries (worker and hours, never pay) and job dates, plus crew dispatch when work orders are installed. Drag an appointment to reschedule it (jobs.edit; opening hours, overlaps and the day cap still apply). Works on a phone.', ['project'], { source: 'own CRM + job records' }),
          // ---- r13-field ----
          T('plans', 'Maintenance Plans', "Recurring work on a customer's property (roof maintenance, facility upkeep): a plan per job with a repeat rule such as every 3 months, draft visits filled in weeks ahead on the Calendar and the Dispatch Calendar at the same local time across daylight-saving changes, skip or move one visit without touching the rest, an optional draft work order per visit for a crew, and optional recurring invoice drafts (money.edit; never issued or sent).", ['project'], { source: 'own job records' }),
          // ---- end r13-field ----
                    T('facility', 'Facilities', 'The facility maintenance program for a building: the Jan-Dec yearly schedule of task cards, the coordinator console for volunteer reports that became Needs Bid jobs, the equipment register, and the two-key public page settings. Volunteers perform only the task card exactly as written; anything else is reported and becomes a separate job.', ['project'], { source: 'own facility records' }),
          T('map', 'Job Map', 'Every live job with a location on an OpenStreetMap map. Addresses are geocoded one per second through OpenStreetMap Nominatim only when GEOCODE_ENABLED=1; otherwise the page says which jobs are not located. Under the map, every job grouped by city (also when the map cannot load) with a count of jobs that still need a geocode.', ['project'], { source: 'own job records + OpenStreetMap' }),
          T('checklists', 'Checklists', 'Reusable checklist templates (roof inspection, tear-off day, final walkthrough or your own) and every checklist on a job with its progress. A job gets its checklists on the Job page.', ['project'], { source: 'own job records' }),
          T('chat', 'Field Chat', 'Type or paste what happened ("spent 240 at ABC on 26-63 shingles") and the AI model proposes one entry (new job, job change, cost, payable, receivable, payment, note or photo filing) as a read-back card with the amounts in words. Nothing is saved to a job until you tap Confirm; each Send is a metered AI call.', ['project'], { source: 'own job records + AI model' }),
          T('dashboard-mine', 'My Dashboard', 'Your own page of up to six widgets from saved reports: a count, a sum, or the top 10 rows. Each person arranges their own.', ['project'], { source: 'own records' }),
          T('trash', 'Trash', 'Jobs moved to the trash (and jobs merged into another job). Restore brings a job back exactly as it was; permanent delete is owner-only and only from here.', ['project'], { source: 'own job records' }),
          T('archived', 'Archived', 'Jobs taken off the board by Archive (singly or in bulk). Nothing is deleted and nothing auto-deletes here; Restore puts a job back on the board exactly as it was.', ['project'], { source: 'own job records' }),
        ],
      },
      {
        title: 'Photos',
        tools: [
          T('photo-inbox', 'Photo Inbox', 'Upload hundreds of photos at once (or copy them from Google Photos) into a folder, then select them by day and file each batch to a job. Photos taken inside the GPS circle of a job can be filed in one press.', ['project'], { source: 'own photos + Google Photos when you connect it' }),
          T('camera', 'Camera', 'Phone camera for job photos and video: stage chips, GPS-sorted job picker, Quick Caption by voice, and an offline queue that uploads when the signal comes back.', ['project'], { source: 'own photos' }),
          T('feed', 'Photo Feed', 'Every photo and video across jobs, newest first, grouped by job and day, with tag, user, stage, date and job filters and a search box.', ['project'], { source: 'own photos' }),
          T('photos', 'Photos', 'Photos of one job by stage and date: tag, move to another job, make a before/after pair, share, and the trash (restore within 30 days).', ['project'], { source: 'own photos' }),
          T('job-files', 'Job files', 'Photos and documents on one job, in folders, grouped by room, roof face, or line. Select all files the group you are looking at.', ['project'], { source: 'own job records' }),
          T('photo', 'Photo', 'One photo: large preview, caption, tags, comments with @mentions, annotations drawn over it (the original stays untouched) and download.', ['project'], { source: 'own photos' }),
          T('dashboard', 'Dashboard', 'Photo activity by user and day, photos per job, jobs with no photos in 7 days and checklist progress.', ['project'], { source: 'own photos' }),
          T('reports', 'Photo Reports', 'Photo Report, Daily Log and Progress Recap pages made from the photos of a job: pick and order photos, edit captions, finalize to a public page you can print or save as PDF.', ['project'], { source: 'own photos' }),
          T('photo-ai', 'Photo AI', 'For one job: summarize its photos, write a daily log, a progress recap or a walkthrough note from what you said, and translate text into Spanish or English. Each is a Run button with its estimated cost shown first; results are saved as draft Photo Reports or translations.', ['project'], { source: 'own photos + Claude on Run' }),
          T('share', 'Share Links', 'Gallery, live timeline, guest access and showcase links for a job, with the website widget snippets. Each shows only its own photos and a city, never an address; turn a link off any time.', ['project'], { source: 'own photos' }),
        ],
      },
      {
        title: 'Sales',
        tools: [
          T('proposals', 'Proposals', 'Every proposal for this project with its status (draft, ready, viewed, signed, declined, expired) and a form to start one from a job, a template and a measure. Nothing is emailed: you copy the link.', ['project'], { source: 'own job records' }),
          T('proposal-trash', 'Proposal Trash', 'Proposals moved to the trash. A proposal that was sent or signed is voided on its way in (its customer link shows voided, never a dead page). Restore brings a proposal back — a voided one stays voided; permanent delete is owner-only and only from here. Each proposal is deleted permanently on its own 30 days after the day it was trashed.', ['project'], { source: 'own job records' }),
          T('change-orders', 'Change orders', 'Every change order across the proposals of this project with its status (draft, waiting for the customer, approved, rejected), a search over customer, address and number, and links to the order and its proposal.', ['project'], { source: 'own change order records' }),
          T('proposal', 'Proposal', 'One proposal: Good / Better / Best priced from the catalog and the measure, discount and optional sales tax, intro, terms and warranty text, photos, the customer link, the PDFs, the signature and change orders.', ['project'], { source: 'own job records' }),
          T('templates', 'Templates', 'Good, Better and Best proposal templates built from the catalog: items per option, margin or markup per option, intro, terms and warranty with merge tags, and a price preview from typed roof numbers. An option with an item that has no cost reads incomplete.', ['project'], { source: 'own catalog' }),
          T('order', 'Material Order', 'Material list for the signed option grouped by supplier, quantities from the measure, CSV and PDF to hand to the supplier. No live ordering.', ['project'], { source: 'own job records' }),
          T('orders', 'Material Orders', 'Every material order across your jobs in one list: status, job address, supplier, total and the supplier order number, with search, status filter, sort and a guarded delete. Totals are quantity times unit cost in cents; a line without a cost counts as zero and is flagged.', ['project'], { source: 'own job records' }),
          // ---- r11-money ----
          T('work-orders', 'Work Orders', 'What each crew does on which job and when: work orders with instructions, a materials note and a scheduled start and end, crews with their members (logins or outside subcontractors), and My work orders, the home page a crew or subcontractor works from (accept, decline, start, done). Scheduled work orders show on the Dispatch Calendar. Nothing is texted or emailed; no prices.', ['project'], { source: 'own job records' }),
          // ---- sub-bidding (migration 246) ----
          T('sub-bids', 'Sub Bids', 'Scope packages on a job (trade, checklist, photos and files, due date, job walk), the sub directory with insurance and W-9 badges, invites by trade and radius, a no-login bid page for each sub, a side-by-side leveling matrix that flags left-out scope, and one-click award into a work order. Invites email only when Outbound email is on; prices need money.view and never reach the work order.', ['project'], { source: 'own job records' }),
          // ---- end sub-bidding ----
          // ---- Roofr parity lane 3 (migration 258) ----
          T('estimator', 'Instant Estimator', 'A public page where a homeowner types an address and contact details. Every visitor becomes a CRM lead (source instant estimator) with a Field job card. A price range shows only when the accuracy gate passes, you typed your own price per square for that roof type and slope, and a drawn roof area exists for the address; otherwise they read we will contact you. Nothing is priced for you.', ['project'], { source: 'own job records' }),
          // ---- end Roofr parity lane 3 ----
          // ---- estimating (Cotality Estimate parity, migration 334) ----
          T('estimates', 'Estimates', 'Insurance-class estimates for a job: structure, emergency or contents. Each one has areas (rooms with openings, a roof from a measure, an exterior), line items with four price components, waste, O&P and tax flags, depreciation and a coverage, and a totals page (overhead and profit, up to four taxes, regional factors, discounts, minimum charges, coverages, deductible). RCV, depreciation, ACV and net claim are recomputed on every save.', ['project'], { source: 'own job records' }),
          T('trades', 'Trades', 'Names and hourly rates for estimate labor. A rate stays empty until you type it. On a line, hours times that rate is shown beside the labor price with a Use this button. Nothing fills the labor price on its own.', ['project'], { source: 'own job records' }),
          T('claim-totals', 'Claim totals', 'The estimates of one job added together: materials, labor, equipment, market conditions and subtotal, with taxes and overhead when you ask, a coverage summary, and a deductible that is each estimate\'s own, none, or an amount you type. With nothing ticked, only estimates that have nothing newer under them are included. The view does not change the estimates.', ['project'], { source: 'own job records' }),
          T('estimate', 'Estimate', 'One estimate: lines by area, Recap (by area, category, coverage, action or trade), Summary (materials and labor hours), Totals and Audit, plus the XML file in the desktop app import vocabulary.', ['project'], { source: 'own job records' }),
          T('claim', 'Claim', 'Claim pages for one job: loss summary from the typed claim record, policy dates, coverages A through D, assignments, milestones, a timeline with search, blank authorization and completion forms, and one list of photos, files, forms and notes. Copying a coverage onto an estimate is a button. The estimate is recomputed on the server.', ['project'], { source: 'own job records' }),
          // ---- end estimating ----
          // ---- end r11-money ----
          T('plan-ai', 'Read a plan with AI', 'Upload a plan PDF and get a list of what the drawing prints: notes, materials, printed dimensions and questions to confirm, each tagged with its sheet. The AI reads text only. It does not measure and does not estimate sizes, areas or prices.', ['project'], { source: 'your plan PDF + Claude' }),
        ],
      },
      {
        title: 'Money',
        tools: [
          T('payments', 'Invoices & Estimates', 'The same Payments page as CRM, inside Field so nobody switches apps: estimates and invoices numbered by the job ID, estimate templates (start from one, Prev/Next, save any estimate as a template), scope of work built from the lines and the spec library, products, recorded payments. Online payment is off.', ['project'], { source: 'own CRM records' }),
          T('change-order', 'Change order', 'Edit a draft or review a shared change order.', ['project'], { source: 'own change order records' }),
          T('receivables', 'Accounts Receivable', 'The same company-wide receivable list as Books: job A/R lines and issued invoices, aging, and a check against the Books A/R account. Needs money.view.', ['project'], { source: 'own ledger + job records' }),
          T('payables', 'Accounts Payable', 'The same company-wide payable list as Books: job bills and unpaid company expenses, aging, mark paid (the job-page action), and a check against the Books A/P account. Needs money.view.', ['project'], { source: 'own ledger + job records' }),
          T('profit', 'Job Profit', 'Every job with its price, money received, costs, payables, gross profit, margin and what is still owed, plus the totals. Thinnest margins first. Company expenses sit on their own line, outside every job.', ['project'], { source: 'own job records' }),
          T('expenses', 'Company Expenses', 'Accounts Payable bills tied to no job (office, admin, subs paid outside a job), with their total. Never counted in any job total or the board.', ['project'], { source: 'own job records' }),
          T('timesheets', 'Timesheets', 'Hours per worker per day for a week (Mon to Sun), labor cost where a worker has a rate, the week as CSV, and the workers list with rates. Timers start and stop on the Job page.', ['project'], { source: 'own job records' }),
          T('time-report', 'Time report', 'Hours and labor cost by worker, by job and by week for any date range (default: the last four weeks), each table as CSV. Reminders (clock out, forgot to clock in, submit the week) live on Timesheets.', ['project'], { source: 'own job records' }), // 097
          T('commissions', 'Commissions', 'Commission plans (a percent of gross profit, revenue or money collected, plus a flat amount) and every commission computed on a job with its status: pending, approved, paid. Bookkeeping only; nothing is paid from here.', ['project'], { source: 'own job records' }),
          T('report-builder', 'Report Builder', 'Build a report on jobs, contacts, tasks, estimates, invoices, payments, receivables, costs, time entries, company expenses, activity, the Job Log or commissions: columns, filters, sort, group by, totals. Save it, export CSV or Excel, schedule it by email, set an alert, bulk-edit jobs and tasks from the rows. Presets: Unpaid Invoices, User Activity, Sold Jobs, Days in Lead Status, A/R Aging, year-over-year sold revenue, revenue by lead source.', ['project'], { source: 'own records' }),
          // ---- r12-sales ----
          T('performance', 'Performance', 'Sales performance: revenue won and jobs won by month, lead sources with leads, won and close rate, a team leaderboard by sales rep (won count and value), and lost jobs with their lost reasons. Values are the Job Profit contract value (price plus signed change orders); a crew login sees only its own jobs and a rep without money.edit sees only their own commission. Every table exports as CSV.', ['project'], { source: 'own job, proposal and CRM records' }),
          // ---- end r12-sales ----
          // ---- r13-field ----
          T('activity', 'Team Activity', 'Per teammate over a date range: jobs made or changed, photos taken, CRM notes, tasks done, hours, and appointments held or missed; plus an Appointment report by calendar owner with the show rate. Labor cost and commission need money.view, and a commission shows only to the rep, owners, admins and money.edit. Every table exports as CSV.', ['project'], { source: 'own job, photo, task, time and calendar records' }),
          // ---- end r13-field ----
        ],
      },
      {
        title: 'Resources',
        tools: [
          T('job-forms', 'Job forms', 'Blank forms you build and fill on a job: text, date, yes or no, and a note. Nothing is copied from a carrier. An answer left blank stays blank.', ['project'], { source: 'own job records' }),
          T('documents', 'Documents', 'Every file on every job plus project-level files: folders, search, who may open each one (team, owner only, customer), the Drive mirror status, and markdown templates with merge fields that Generate turns into a stored document. A job gets its files on the Job page (Documents tab).', ['project'], { source: 'own job records' }),
          T('catalog', 'Catalog', 'Materials and labor with how each is measured (squares, eaves, rakes, ridges, hips, valleys, flashing, or each), coverage per unit, waste, tax, pitch band and supplier. Costs stay empty until typed or imported from a supplier price list; every change is logged.', ['project'], { source: 'own catalog' }),
          // ---- Shelf v1 (2026-12-18, migration 892; MERCH flag, default off) ----
          T('shelf', 'Shelf', 'Shelf — Merchandising & Inventory: the Classic twin of the ROS Shelf pages for stores that sell goods. Items with SKUs, barcodes and one-of-one unique numbers, departments and categories, margin and GMROI by department, sell-through, dead stock, low stock, scan checkout, count sessions and draft purchase orders (never sent). Same merch_* records as ROS; writes ride actions (checkout, price, po_draft, count_approve, item) and are role-gated in the store.', ['project'], { source: 'own merchandising records' }),
          T('snippets', 'Text Snippets', 'Saved phrases you insert into any photo caption or report with one click.', ['project'], { source: 'own records' }),
          // Crawl batch 7 (2026-12-20): these two pages were served by plugins but never registered, so their
          // API schema links 404'd from every page's API panel. Registered now; the plugin routes still serve the pages.
          T('agents', 'Agent Library', 'Save an agent once, hire it into any project: reusable agent packages with a role, instructions and tool grants, hired per project from the library.', ['project'], { source: 'own agent packages' }),
          T('flows', 'Flows', 'Visual workflow automation for this project: triggers, steps and run history for the n8n workflows behind the business, drafted first and never sending on their own.', ['project'], { source: 'own workflow records' }),
          T('whats-new', "What's new", 'Release notes for Jobs, newest first.', [], { source: 'docs/CHANGELOG-field.md' }),
          T('mobile', 'Mobile requirements', 'Supported phone browsers, how to add Jobs to a home screen, and what to try when something will not load.', [], { source: 'RankHub help' }),
          T('status', 'Status', 'Is the app up: database, migrations, job queue depth and when the background worker and its scheduler last ticked. The same page is public at /status.', [], { source: 'RankHub runtime' }),
        ],
      },
      {
        title: 'Integrations',
        tools: [
          T('import', 'Import Sheet', 'One-time import of the Customers, Master List, Job Costing, Accounts Payable and Accounts Receivable tabs from CSV, with a preview before anything is saved.', ['project'], { source: 'pasted CSV' }),
          T('estimator-embed', 'Add Instant Estimator to your site', 'Paste one of your estimator links and get the copy-paste snippet for your website, a sandboxed iframe or a script tag that builds it, with a live preview of the framed form. Nothing is saved and nothing is priced here.', ['project'], { source: 'own job records' }),
          T('export', 'Data Export', 'Every table in this project (contacts, jobs, bids, costs, payables, receivables, Job Log, tasks, documents, payments, time, expenses, budgets, commissions) as CSVs in one zip.', ['project'], { source: 'own records' }),
          T('webhooks', 'Webhooks', 'Owner only: send photo added, photo tagged, comment added and report finalized events to your own URL, signed with HMAC-SHA256 (X-RankHub-Signature), retried up to 4 times, with a delivery log.', ['project'], { source: 'own records' }),
        ],
      },
      {
        title: 'Settings',
        tools: [
          T('brand-kit', 'Brand Kit', 'One approved brand kit per project (logo variants, colours, fonts, voice, photo style, credential line and an asset library). Import a draft from your website, review it with sources and conflicts, approve it, and it styles proposals, invoices, estimator links and new websites. AI can draft and import but only an owner or admin can approve.', ['project'], { source: 'own CRM records' }),
          T('settings', 'Company settings', 'Locations (offices or branches, each with its own phone and time zone; jobs carry one and the Job Board filters by it), branding (logo and colour on the estimate and invoice pages customers open), the workspace time zone and your own, the feature toggles and labs, and Drive copies (per project, off by default: whether job photos, documents and signed proposals copy to the shared Drive job folders).', ['project'], { source: 'own workspace settings' }),
          T('team', 'Team', 'Who can do what in Jobs: members with their workspace role, field role and status; roles (seed Owner, Crew lead and Crew, or make your own) with permissions such as money.view; user groups; invitations as a link you copy (nothing is emailed); deactivate and reactivate logins. Jobs get their people on the Job page Team tab.', ['project'], { source: 'own team records' }),
          T('ai-receptionist', 'AI Receptionist', 'An add-on that answers this project\u2019s phone number with your greeting, records the call, connects the caller to your transfer number or takes a recorded message, transcribes and summarizes it, and puts the caller on the Job Board as a lead. Setup wizard (business name, hours, services, greeting, voice, transfer number, number pick/buy/port), a free 30-day trial, and the call log. It answers through the Phone System\u2019s Twilio connection and only ever answers — it never dials out; until the connection, a number and a plan or trial all exist, the page names exactly what is missing.', ['project'], { source: 'own call records' }),
          T('workflows', 'Workflows', 'The status lists the Job Board runs on: one per job type when wanted, each with its statuses in order (name, color, kind, customer-journey step). Add, rename, recolor, reorder, hide or remove a status; hide or archive a workflow. The nine sheet statuses are built in and stay.', ['project'], { source: 'own job records' }),
          T('organize', 'Organize', 'Labels (colored tags on jobs), groups (your own sets of jobs, or smart groups built from rules), job templates (defaults a new job starts from, with its checklists) and custom fields (your own fields on every job).', ['project'], { source: 'own job records' }),
        ],
      },
    ],
  },
  // Property Management (Marcos, 2026-10-12): its own app, the sixth, sold on its own (workspace_apps app 'pm', GHL product
  // rankhub-pm, checkout env BILLING_PM_CHECKOUT_URL). The realty field RF1-RF5 pages moved here from the Field toolkit with
  // the same handlers (src/tools/field-pm.js, src/tools/field-pm-leases.js) and stores (src/pm/*.js); work orders and the
  // Turn, Maintenance and Inspection jobs stay on the Field job engine (JOB_ENGINE_TOOLKITS). Every old /field/<page> URL
  // answers 301 to /pm/<page> (PM_MOVED). Listing field work (realty spec RF7, routes 13-15) is the Listings section
  // (src/tools/field-pm-listing.js); the seller's showing card is /share/showing/<token> (src/routes/pm-share.js).
  // /pm/property, /pm/unit, /pm/maintenance-request, /pm/inspection and /pm/lease need an id (phone nav skips them,
  // src/ui/mobile-nav.js NAV_EXCLUDED).
  {
    key: 'pm',
    app: 'pm',
    title: 'Property Management',
    tagline: 'Properties, units, maintenance, owner approvals, inspections, turns, leases and listing field work (prep, showings, keys and signs). Work orders and their jobs run on the Field job engine.',
    sections: [
      {
        title: 'Properties',
        tools: [
          T('properties', 'Properties', "Find a building or add one. Open it to manage units, ownership shares and repair approvals.", ['project'], { source: 'own property records' }),
          T('property', 'Property', "Check the units and owners here before assigning work or sharing portal access.", ['project'], { source: 'own property records' }),
          T('units', 'Units', "Find a vacant unit or review who is moving out. Open a unit for details and repair history.", ['project'], { source: 'own property records' }),
          T('unit', 'Unit', "Review occupancy and rent, update the unit details or start work here.", ['project'], { source: 'own property records' }),
        ],
      },
      {
        title: 'Maintenance',
        tools: [
          T('maintenance', 'Maintenance', "Review open requests first. Check emergencies, confirm the unit and create a work order when ready.", ['project'], { source: 'own property records' }),
          T('maintenance-request', 'Maintenance request', "Confirm the problem and permission to enter. Set the priority and spending limit before assigning work.", ['project'], { source: 'own property records' }),
          T('approvals', 'Owner approvals', "Check which repair prices need an owner decision. A blank approval limit requires approval for every priced repair.", ['project'], { source: 'own property records' }),
        ],
      },
      {
        title: 'Inspections and turns',
        tools: [
          T('inspections', 'Inspections', "Schedule a visit or open a checklist to record the condition of a unit.", ['project'], { source: 'own property records' }),
          T('inspection', 'Inspection', "Record photos and notes for each item. The owner portal can show the saved report, so review it before saving.", ['project'], { source: 'own property records' }),
          T('turns', 'Turns', "Track a unit from move-out notice to its next lease. Moving a card changes the unit status. Review deposit deductions separately.", ['project'], { source: 'own property records' }),
        ],
      },
      {
        title: 'Leases',
        tools: [
          T('leases', 'Leases', "Choose a worklist or draft a lease. Review the terms before activation starts the rent schedule.", ['project'], { source: 'own property records' }),
          T('lease', 'Lease', "Review residents, rent and payments. Open the move-in checklist or record notice to start a turnover. Late fees need staff approval before posting.", ['project'], { source: 'own property records' }),
          T('rent-roll', 'Rent roll', "Check the current rent and deposit for each lease. The balance shows unpaid invoices. Use Rent and collections for payment history.", ['project'], { source: 'own property records' }),
        ],
      },
      {
        title: 'Listings',
        tools: [
          T('listing-prep', 'Listing prep', "Choose a listing date to plan work backwards. Review each finding and decide whether to fix it, disclose it or adjust the price.", ['project'], { source: 'own property records' }),
          T('showings', 'Showings', "Book a visit, check the seller’s response and review feedback. Share the visit details separately.", ['project'], { source: 'own property records' }),
          T('offers', 'Offers', "Compare price, financing, deadlines and contingencies. Enter costs and payoff amounts to estimate what the seller would receive.", ['project'], { source: 'own property records' }),
          T('tours', 'Buyer tours', "Put visits in order and enter travel time between stops. Review the schedule before printing or sharing the tour link.", ['project'], { source: 'own property records' }),
          T('keys', 'Keys and signs', "Check who holds each key, sign or remote. Record returns and lost items. Keep access codes out of these records.", ['project'], { source: 'own property records' }),
          // 2026-11-01: the screen for the lux-photo API on the company VPS (edits run on Marcos's laptop GPU). Owner workspace,
          // owner or admin only (src/realty/lux-photos.js accessProblem); hidden from the nav elsewhere (views/layout.ejs hiddenTool).
          T('listing-photos', 'Listing photos', 'Edit and deliver listing photos: drop the shots of a listing, watch the photo editor work through them, compare before and after, approve the version to use and download the MLS or web set. Altered photos are held back until they are disclosed. Owner and admins only.', ['project'], { source: 'own photo service (lux-photo)', aka: 'Photos, lux-photo, photo editing' }),
        ],
      },
    ],
  },
  // Concierge (program, 2026-10-07): TrnKey-class moves, one of the five apps. Spec
  // docs/superpowers/specs/2026-10-07-concierge-app-design.md. Plan A pages; Plan B adds the portal, vendors,
  // templates and itinerary, Plan C the partners. /concierge/move and /concierge/request need an id (phone nav skips them).
  {
    key: 'concierge',
    app: 'concierge',
    title: 'Concierge',
    tagline: "A realtor refers a client's move; the repair business does the work. Each side sees its own slice.",
    sections: [
      {
        title: 'Moves',
        tools: [
          T('home', 'Concierge Home', 'Moves that need action: new requests, repairs waiting for a crew and escalations, plus the moves you referred. Nothing is sent to anyone from here.', ['project'], { source: 'own Concierge records' }),
          T('moves', 'Moves', 'Every move this business referred or received, with stage, status and the closing and possession dates. Filter by status and stage; each table exports as CSV.', ['project'], { source: 'own Concierge records' }),
          T('refer', 'Refer a move', "Refer a client's move to one of your repair businesses: client, role, address, the four dates and the stage. The repair business gets the client and a deal in its own pipeline.", ['project'], { source: 'own CRM records' }),
          T('move', 'Move', 'One move: stage, dates, requests and their repairs, and the log both sides read. The business doing the work also sees the job; the referrer sees status only, never prices.', ['project'], { source: 'own Concierge records' }),
          T('referrals', 'Partner Referrals', 'Cross-workspace partner referrals (TrnKey parity): the client snapshot, transaction dates, who referred the client (partner credit and co-branding) and a journey status the partner reads on a token link. No prices, no access codes in the shared snapshot.', ['project'], { source: 'own Concierge records' }),
          T('referral-new', 'New Partner Referral', 'Create a partner referral: client, role (buyer, seller, renter, resident, investor, commercial), property, the four transaction dates and the referrer name, email and company. Mints the partner status link, shown once.', ['project'], { source: 'own Concierge records' }),
          T('referral', 'Partner Referral', 'One partner referral: advance the journey status (submitted, assigned, scheduled, in progress, completed, canceled), and mint or revoke the partner status link.', ['project'], { source: 'own Concierge records' }),
        ],
      },
      {
        title: 'Work',
        tools: [
          T('requests', 'Requests', 'Repair requests on the moves referred to this business, emergencies first, with kind, urgency and status.', ['project'], { source: 'own Concierge records' }),
          T('request', 'Request', 'One request: its repairs, accept or decline, send each repair to a crew as a draft work order, price the catalog repairs into one proposal, and the draft invoice when every repair is done.', ['project'], { source: 'own Concierge + job records' }),
        ],
      },
    ],
  },
  // Office v1 (2026-12-18): the document library + templates + Docs editor, riding the Field app
  // (same entitlement, operations shell). One store (src/office/documents.js) behind these Classic
  // pages and the ROS pages (/ros/office). Bodies are the safe rich subset of the proposal pages.
  {
    key: 'office',
    app: 'field',
    title: 'Office',
    tagline: 'Every written document of the business in one place: write it in the Docs editor, keep it in the library, start from a template.',
    sections: [
      {
        title: 'Documents',
        tools: [
          T('documents', 'Document Library', 'Every office document of this business: search the library, start a blank document or one from a template, and manage the template shelf. Documents link to a job or a customer and stay in the project.', ['project'], { source: 'own Office records' }),
          T('document', 'Document Editor', 'Write one document in the Docs editor (headings, lists, tables), link it to a job or customer, save it, save a copy as a template, or delete it.', ['project'], { source: 'own Office records' }),
          T('document-view', 'Document', 'One office document rendered the way the customer page and the PDF show it, ready to print.', ['project'], { source: 'own Office records' }),
        ],
      },
    ],
  },
  // Books (spec docs/superpowers/specs/2026-10-07-books-app-design.md): QuickBooks-class ledger, one book per project.
  // Every page is a tool (REST/MCP included); the spec's /books/accounts/:id style paths redirect here (src/routes/books.js).
  {
    key: 'books',
    app: 'books',
    title: 'Books',
    tagline: 'A double-entry ledger under every invoice, payment, bill and job cost RankHub already keeps. One book per project; nothing is sent or paid.',
    sections: [
      { title: 'Overview', tools: [
        T('home', 'Books Home', 'Cash, A/R, A/P, net income this month and margin for this book, read from the ledger on the book\'s accounting basis.', ['project'], { source: 'own ledger' }),
        T('alerts', 'Alerts', 'What is off in the books: Books vs Jobs differences with their cause, dates out of range, entries on the wrong date, Uncategorized balances, overpaid or aged A/R, undeposited funds, records removed from Books, Paid jobs with nothing billed, losing jobs and duplicate-looking lines. Each row opens the record to fix it; dismiss one with a note.', ['project'], { source: 'own ledger + job records' }),
        T('receivables', 'Accounts Receivable', 'Every open receivable in this project: job A/R lines and issued invoices, with customer, dates, amount, paid, balance and age. Aging is current, 1-30, 31-60, 61-90 and 90+. The open total is checked against the Books A/R account on the accrual basis. CSV.', ['project'], { source: 'own ledger + job records' }),
        T('dunning', 'Reminders', 'Draft payment reminders built from open A/R by age. Drafts only: nothing is sent from Books; review, send through your normal channel, then mark sent.', ['project'], { source: 'own ledger + job records' }),
        ...(config.books?.paymentsAgent ? [T('payments-agent', 'Payments Agent', 'Proposal-only agent over Books: draft invoices for installed-but-unbilled work, chase drafts for overdue A/R, and supplier-bill to purchase-order match suggestions, all in an owner approval queue. It never sends an invoice or a chase message and never moves money; approval creates drafts only.', ['project'], { source: 'own ledger + job records' })] : []), // G-25 (PAYMENTS_AGENT, default off): entry exists only while the flag is on
        T('unbilled', 'Unbilled Charges', 'Billable charges waiting for an invoice: record a charge against a customer, then add charges to a new invoice in one step.', ['project'], { source: 'own ledger + job records' }),
        T('saved-reports', 'Saved Reports', 'Reports you run again and again, saved with their dates and basis. One click runs them.', ['project'], { source: 'own ledger' }),
        T('close-checklist', 'Close Checklist', 'The month-end close, step by step, every step computed live from the ledger: uncategorized money, undeposited funds, trial balance, A/R tie-out, then close the period.', ['project'], { source: 'own ledger' }),
        T('sales-receipts', 'Sales Receipts', 'Cash sales that never become a receivable: money to Undeposited Funds, income and sales tax posted to the ledger. Deposit later from Record Deposit.', ['project'], { source: 'own ledger' }),
        T('credit-memos', 'Credit Memos', 'Every credit memo in this book: created on the customer document in Sales, posted by Books when applied.', ['project'], { source: 'own ledger + job records' }),
        T('payables', 'Accounts Payable', 'Every open payable in this project: job bills and unpaid company expenses, with vendor, dates, amount, paid, balance and age. Mark paid uses the same action as the job page. The open total is checked against the Books A/P account on the accrual basis. CSV.', ['project'], { source: 'own ledger + job records' }),
      ] },
      { title: 'Ledger', tools: [
        T('accounts', 'Chart of Accounts', 'Every account of this book with its balance on the accrual or cash basis; add accounts, rename or retype them, deactivate ones you no longer use.', ['project'], { source: 'own ledger' }),
        T('account', 'Account Register', 'One account: every line with its entry, source and running balance.', ['project'], { source: 'own ledger' }),
        T('journal', 'Journal', 'Every entry in this book, newest first: date, source (invoice, payment, bill, cost, manual), amount and whether it was reversed.', ['project'], { source: 'own ledger' }),
        T('journal-entry', 'Journal Entry', 'One entry: its lines, basis, source record and override; manual entries can be reversed here.', ['project'], { source: 'own ledger' }),
        T('journal-new', 'New Journal Entry', 'Post a manual entry (opening balances, accruals, corrections). It must balance on the accrual and cash bases.', ['project'], { source: 'own ledger' }),
        T('deposit', 'Record Deposit', 'Move collected payments out of 1050 Undeposited Funds into a bank account: tick the payments, pick the bank and the date. One entry per deposit; a payment is deposited once. Also the one-time catch-up for back-filled history.', ['project'], { source: 'own ledger' }),
        T('close', 'Close the Books', 'The closing date (nothing posts on or before it without a reason) and every post into a closed period.', ['project'], { source: 'own ledger' }),
      ] },
      // Books PR 4 (spec "Routes and screens" /books/bank...): statements come in by CSV/OFX; every line is matched, added or excluded by a click.
      { title: 'Bank', tools: [
        T('bank', 'Bank Accounts', 'The bank, savings, card and cash accounts of this book, each on one ledger account: ledger balance, lines waiting for review, last reconciled statement. Add one from the chart.', ['project'], { source: 'own ledger' }),
        T('bank-import', 'Bank Import', 'Paste or choose a CSV or OFX statement, map the columns, preview (reads only), import. Each line lands once (FITID or date, amount, payee); the same file twice adds nothing; nothing is posted.', ['project'], { source: 'own ledger' }),
        T('bank-review', 'Bank Review', 'Every imported line: Match it to a deposit, a paid bill or expense, a transfer or an entry already in the books; Add it as a new entry on a category; or Exclude it. Proposals are the same amount within 5 days. Undo returns a line to New.', ['project'], { source: 'own ledger + job records' }),
        T('bank-rules', 'Bank Rules', 'Rules that suggest a category for imported lines (text, direction, amount range, bank), first match by priority, with a 90-day test. Auto-add (owner only) posts a matching line at import.', ['project'], { source: 'own ledger' }),
        T('bank-reconcile', 'Reconcile Bank', 'Statement ending date and balance, tick the lines that cleared, difference to zero, Finish (owner). A finished statement locks its lines; an owner may finish with a logged adjustment.', ['project'], { source: 'own ledger' }),
        T('bank-spending', 'Bank Spending', 'What the imported statement lines say for a date range: money in, money out and net, the top payees, totals by category (the account a line was added or matched to, or its rule suggestion), by month and by bank account. Reads only. from, to, bank_account_id, top, include_excluded.', ['project'], { source: 'own ledger' }),
      ] },
      // Books PR 5 (spec "Routes and screens" /books/bills, /books/vendors, /books/receipts): the bill rules on the existing
      // A/P. Accounts Payable (Overview) is the bills list; nothing is paid online.
      { title: 'Payables', tools: [
        T('bill', 'Bill', 'One job bill or company expense: vendor, invoice and due dates, expense account, approvals, the receipt it came from and its ledger entries. Approve, reject, mark paid (from which bank or card), change the due date or account.', ['project'], { source: 'own ledger + job records' }),
        T('vendor-credits', 'Vendor Credits', 'Credits vendors owe you back, recorded as credit-kind company expenses and posted through the normal expense flow.', ['project'], { source: 'own ledger + job records' }),
        T('purchase-orders', 'Purchase Orders', 'Orders to vendors with lines and totals. Convert an order to a bill when the goods arrive and it lands in Accounts Payable through the normal bill flow.', ['project'], { source: 'own ledger + job records' }),
        T('vendors', 'Vendors', 'Every vendor of this book: terms, bills, open and paid this year, insurance certificate and license expiry flags. Add a vendor; archived ones are kept with their bills.', ['project'], { source: 'own ledger + job records' }),
        T('vendor', 'Vendor', 'One vendor: contact, terms (the due date of new bills), default expense account, insurance certificate and license, and every bill.', ['project'], { source: 'own ledger + job records' }),
        T('receipts', 'Receipts', 'The receipt inbox: Camera photos tagged Receipt and files added from Documents. Open one to read it (AI, from the thumbnail) and confirm it as a bill.', ['project'], { source: 'own records + metered AI' }),
        T('receipt', 'Receipt', 'One receipt: Read with AI fills vendor, date, total, tax and method for you to check; Confirm creates exactly one bill (a job bill, or a company expense) and links it; Discard.', ['project'], { source: 'own records + metered AI' }),
      ] },
      // Books PR 6a (spec "Routes and screens" /books/mileage, /books/mileage/new, /books/1099): trips at the IRS rate of their
      // date, and the 1099 year totals. Nothing is filed or sent. Sales tax periods wait for spec open question 3.
      { title: 'Compliance', tools: [
        T('mileage', 'Mileage', 'The mileage log of this book for a year: every trip with its job, route, miles, business purpose, the IRS rate of its date and the deduction; totals by year and by vehicle; the dated IRS rate table with its irs.gov sources (owners add a newly published rate). Each business trip posts Dr Mileage, Cr Owner\'s Equity.', ['project'], { source: 'own ledger + IRS rates' }),
        T('mileage-new', 'Log a Trip', 'The phone form for one trip: date, miles, from and to, business purpose, job, vehicle. The deduction uses the IRS business rate in force on the trip date. Opened with an id, it edits or deletes that trip.', ['project'], { source: 'own ledger + IRS rates' }),
        T('1099', '1099 Summary', 'Per vendor marked for 1099: bill payments made from a bank or cash account in a calendar year, card payments shown apart and not counted, against the year\'s IRS threshold ($600 through 2025, $2,000 for 2026); tax ID last 4 and W-9 on file; vendors not marked but paid at or over the threshold. CSV (owner). Nothing is filed or sent.', ['project'], { source: 'own ledger' }),
        T('tax', 'Sales Tax', 'Sales tax collected and owed, read from the Sales Tax Payable account in the ledger, with filing periods: open a period, file and pay outside RankHub, then close it here with the amount paid. Nothing is filed or remitted from Books.', ['project'], { source: 'own ledger' }),
        T('payroll', 'Payroll', 'The payroll register: runs with gross, withholding, employer tax and net per payee. Posting writes one balanced journal (wages and payroll taxes to expense, withholding and employer taxes to Payroll Liabilities, net pay out of the bank). Payroll tax filing happens outside RankHub.', ['project'], { source: 'own ledger' }),
        T('payroll-liabilities', 'Payroll Liabilities', 'What the book owes right now: payroll withholding, employer taxes and sales tax balances from the ledger, with tax deposits recorded when you pay an agency.', ['project'], { source: 'own ledger' }),
        T('owner-draws', 'Owner Draws', 'Money the owner took out or put in: draws and contributions posted to equity, with year-to-date totals. Not salary, not an expense.', ['project'], { source: 'own ledger' }),
      ] },
      // Books PR 7a (spec "Routes and screens" /books/budgets/:year, /books/forecast, /books/recurring; report key
      // budget-vs-actual): budgets, the cash forecast and recurring entries. Nothing is sent or paid.
      { title: 'Planning', tools: [
        T('budgets', 'Budgets', 'The budget of this book for a fiscal year: one row per income and expense account, one column per month, for the whole book or one job. Type it, paste rows from a spreadsheet, or copy last year\'s budget or last year\'s actuals. CSV.', ['project'], { source: 'own ledger' }),
        T('budget-vs-actual', 'Budget vs Actual', 'Each income and expense account for a period: the budget (whole months), the actual from the ledger on the cash or accrual basis, over or under budget and the percent of budget. The whole book or one job. CSV, print.', ['project'], { source: 'own ledger' }),
        T('forecast', 'Cash Forecast', 'Cash for the next 13 weeks (up to 52) and 12 months: the bank balances today, open invoices and job A/R by due date plus the days customers pay late times the share expected to come in, unpaid bills and company expenses, entries already dated ahead, and recurring entries. Every week and month lists where its money comes from; the assumptions are editable.', ['project'], { source: 'own ledger + job records' }),
        T('recurring', 'Recurring Entries', 'Bills, expenses and journal entries that repeat: scheduled ones post on their dates (never into a closed period), reminders show as due and never post by themselves, unscheduled ones post only when you press Create now. Skip, pause, and the list of everything they made. Recurring invoices stay on Maintenance Plans.', ['project'], { source: 'own ledger + job records' }),
      ] },
      { title: 'Inventory and assets', tools: [
        T('inventory', 'Inventory', 'Stock on hand, reorder points and dated movements. Receipts, usage and adjustments update inventory and post balanced entries to the ledger; job usage is tied to a job.', ['project'], { source: 'own inventory + ledger' }),
        T('inventory-value', 'Inventory Value', 'Current inventory quantities and their value at recorded unit cost, with a link to each stock record.', ['project'], { source: 'own inventory records' }),
        T('fixed-assets', 'Fixed assets', 'Asset register, acquisition entry and straight-line monthly depreciation. Each posting uses the immutable ledger; later corrections use the normal reversal path.', ['project'], { source: 'own asset register + ledger' }),
        T('loans', 'Loans', 'The loans and debts of this book: lender, principal, interest rate, payment amount and schedule (weekly, biweekly or monthly from a start date), payments made, and the payoff figure — the remaining balance computed from the schedule. Records only; nothing is posted or paid.', ['project'], { source: 'own loan records' }),
        T('statements', 'Customer statements', 'Create a dated snapshot of customer A/R activity or balance forward and download its PDF. Creating a statement does not send it.', ['project'], { source: 'own A/R ledger' }),
        T('marketing-roi', 'Marketing ROI', 'Enter monthly marketing spend by channel and compare it with leads created and income posted to the ledger by lead source. Same-month attribution is directional, not proof that a channel caused the income.', ['project'], { source: 'own ledger + job records' }),
        T('realty-sync', 'Realty Books Sheet Sync', 'Link the separate Realty Books workbook, check its mapped tabs, review a read-only dry run, and sync mapped rows. RankHub’s Real Estate chart is authoritative; formula tabs and columns are skipped.', ['project'], { source: 'RankHub + connected Google Sheet' }),
      ] },
      { title: 'Reports', tools: [
        T('trial-balance', 'Trial Balance', 'Every account with a balance on a date, debits and credits, accrual or cash basis. CSV.', ['project'], { source: 'own ledger' }),
        T('general-ledger', 'General Ledger', 'Every line per account for a date range with opening and running balances. CSV.', ['project'], { source: 'own ledger' }),
        T('journal-report', 'Journal Report', 'Every entry with its lines for a date range. CSV.', ['project'], { source: 'own ledger' }),
        T('reconcile', 'Books vs Jobs', 'Per job and in total: what the Jobs money pages say (billed, collected, job costs, job bills, company expenses) against the ledger by job, a Difference, a Balanced / Off by verdict and why. Repost differences re-runs the posting for only the rows that differ.', ['project'], { source: 'own ledger + job records' }),
        T('reports', 'All Reports', 'Every Books report in one list, and the management pack PDF (cover, P&L, Balance Sheet, Cash Flow, A/R and A/P agings) for a period.', ['project'], { source: 'own ledger' }),
        T('profit-loss', 'Profit and Loss', 'Income, cost of goods sold, gross profit, expenses and net income for a period, cash or accrual basis. CSV, print.', ['project'], { source: 'own ledger' }),
        T('profit-loss-compare', 'P&L Comparison', 'A period beside the previous period or the same period last year, with the change in dollars and percent.', ['project'], { source: 'own ledger' }),
        T('profit-loss-by-class', 'P&L by Class', 'One column per book (business) in this workspace and a total: the QuickBooks class is the project.', ['project'], { source: 'own ledger' }),
        T('profit-loss-by-location', 'P&L by Location', 'One column per office location (the line location, else its job location) and No location.', ['project'], { source: 'own ledger + job records' }),
        T('profit-loss-by-job', 'P&L by Job', 'One column per job and No job: what each job earned and cost on the ledger.', ['project'], { source: 'own ledger + job records' }),
        T('balance-sheet', 'Balance Sheet', 'Assets, liabilities and equity on a date, with retained earnings and this fiscal year net income. It must balance.', ['project'], { source: 'own ledger' }),
        T('cash-flow', 'Cash Flow', 'Operating, investing and financing activities (indirect method) from net income to the change in the bank accounts.', ['project'], { source: 'own ledger' }),
        T('ar-aging', 'A/R Aging', 'Open customer balances on a date in 0-30, 31-60, 61-90 and 90+ days past due, by customer and by invoice. Always accrual.', ['project'], { source: 'own ledger' }),
        T('ap-aging', 'A/P Aging', 'Open bills and unpaid company expenses on a date by days past due, by vendor and by bill. Always accrual.', ['project'], { source: 'own ledger' }),
        T('sales-by-customer', 'Sales by Customer', 'Income per customer for a period, cash or accrual basis.', ['project'], { source: 'own ledger' }),
        T('expenses-by-vendor', 'Expenses by Vendor', 'Cost of goods sold and expenses per supplier for a period.', ['project'], { source: 'own ledger + job records' }),
        T('expenses-by-account', 'Expenses by Account', 'Cost of goods sold and expenses per account with its share of the total.', ['project'], { source: 'own ledger' }),
      ] },
      { title: 'Settings', tools: [T('settings', 'Books Settings', 'Chart setup, default income, expense and bank accounts, the fiscal year, and the accounting basis (Cash or Accrual).', ['project'], { source: 'own ledger' })] },
    ],
  },
  {
    key: 'assets',
    app: 'seo',
    title: 'Assets',
    tagline: 'Every website and profile we run, in one table.',
    sections: [
      {
        title: 'Assets',
        tools: [T('list', 'Assets', 'Every deployed website and profile: type, URL or handle, brand, who manages it, credential name, last check and status. Owner only.', ['project'], { source: 'assets table + on-demand fetch' })],
      },
    ],
  },
  // FlexMLS Classic UI (2026-12-20): exists only while FLEXMLS_UI=1 (config.flexmlsUi). The
  // Classic pages for the realty/FlexMLS tool cluster (src/realty/tools.js) — until now the
  // cluster was MCP/REST only, with no UI in either shell. Handlers: src/tools/realty.js,
  // loaded only under the same flag; every call runs the REST dispatch (src/api/realty.js)
  // over the one service layer. The Spark-only tools (contacts, saved searches, collections,
  // messages, reverse prospecting, roster) stay agent-only: no Spark key exists.
  ...(config.flexmlsUi ? [{
    key: 'realty',
    app: 'seo',
    title: 'Realty',
    tagline: 'The MLS, live: search FlexMLS in plain English, work a listing, read the market, run a CMA.',
    sections: [
      {
        title: 'Listings',
        tools: [
          T('search', 'MLS Search', 'Search FlexMLS listings in plain English ("active single family homes in Richmond KY under 300000"), or page your own listings. Rows carry address, price, status, beds, baths and square feet; open one for the full listing.', ['project'], { source: 'FlexMLS (your MLS connection)' }),
          T('listing', 'Listing', 'One listing by MLS number: the detail fields, photos and open houses, plus the working actions — create a public share link (confirm first), save a seller or buyer contact to the CRM (confirm first), and draft a social post from MLS facts only. Nothing publishes from here.', ['project'], { source: 'FlexMLS (your MLS connection)' }),
          T('hot-sheet', 'Hot Sheet', 'Listings changed in the last N days — new, price-changed, back on market — optionally limited to one city, zip or county.', ['project'], { source: 'FlexMLS (your MLS connection)' }),
        ],
      },
      {
        title: 'Market',
        tools: [
          T('market', 'Market Report', 'A 12-month market report for a city, zip or county: inventory, median price, days on market, absorption and sale-to-list ratio, with a three-line summary computed from the same tables.', ['project'], { source: 'FlexMLS market statistics' }),
          T('cma', 'CMA', 'A comparable market analysis from MLS data: closed sales near the subject in the last months, same property type, beds +/-1, square feet +/-25% — the comps table, $/sqft median and quartiles, and the implied range. No adjustments; missing fields are named, never filled in.', ['project'], { source: 'FlexMLS (your MLS connection)' }),
          T('help', 'FlexMLS Help', 'Search the FlexMLS help documentation; every result carries its help article link.', ['project'], { source: 'FlexMLS help' }),
        ],
      },
    ],
  }] : []),
  // Net Life Stage NL-A (2026-12-18): exists only while NET_LIFE=1 (config.netlife.enabled).
  // With the flag off the toolkit is absent entirely — the API answers 404 unknown_tool.
  // Handlers: src/tools/netlife.js (loaded only under the same flag). Every tool is
  // seat-scoped: the seat is the credential's own user, never a parameter.
  ...(config.websites?.enabled ? [{
    key: 'sites',
    app: 'seo',
    title: 'Sites — Website Builder',
    tagline: 'Websites for the project: pick a template, edit by chat or structured ops, undo anything, publish when ready. Drafts never touch the live site.',
    sections: [
      {
        title: 'Read',
        tools: [
          T('list', 'Sites — List', 'This project\u2019s sites (template, status, draft/live versions) plus the template catalog (Summit Lead, Trade Pro, Clean Local, One-Page Link).', ['project']),
          T('get', 'Sites — Get', 'One site in this project: its record, the current draft snapshot (tokens + pages + sections) and its version count.', ['project', 'site_id']),
          T('history', 'Sites — History', 'The version timeline for one site: every snapshot with its summary, actor, draft/live state and checkpoints. The undo log.', ['project', 'site_id']),
        ],
      },
      {
        title: 'Build & edit',
        tools: [
          ...(config.websites?.studyFirst
            ? [T('create_from_template', 'Sites — Create From Template', 'Create a draft site from a catalog template (template_slug), filled with the business name. Lands as version 1; nothing is live until publish. With study_category, the stored pattern brief for that category shapes the draft first (section order + pattern sections + a studyFirst stamp) — pattern-level borrowing only, never a studied site\'s words.', ['project', 'template_slug', 'study_category'])]
            : [T('create_from_template', 'Sites — Create From Template', 'Create a draft site from a catalog template (template_slug), filled with the business name. Lands as version 1; nothing is live until publish.', ['project', 'template_slug'])]),          T('apply_edit', 'Sites — Apply Edit', 'Apply structured edits (ops: set_token, set_text, add_section, remove_section, move_section, set_business_name) to the DRAFT. Each call is one undoable snapshot. Never invent prices, warranties or reviews.', ['project', 'site_id', 'ops']),
          T('update_page', 'Sites — Update Page', 'Apply structured ops to a page of the draft (same op vocabulary as apply_edit); one undoable snapshot per call.', ['project', 'site_id', 'ops']),
          T('publish', 'Sites — Publish', 'Promote the current draft snapshot live at /wb/<slug>. The live site never changes except through publish.', ['project', 'site_id']),
          T('undo', 'Sites — Undo', 'Move the draft back one version. The live site is untouched; publish to change what the public sees.', ['project', 'site_id']),
          T('redo', 'Sites — Redo', 'Move the draft forward one version after an undo (until a new edit truncates the redo tail).', ['project', 'site_id']),
          T('restore_version', 'Sites — Restore Version', 'Copy an older version (seq) as the new draft head. The restore itself is a new snapshot, so it is undoable too.', ['project', 'site_id', 'seq']),
        ],
      },
      // Study-First stage (STUDY_FIRST): exists only while the flag is on,
      // nested inside the sites toolkit (which itself needs WEBSITE_BUILDER).
      ...(config.websites?.studyFirst ? [{
        title: 'Study-first',
        tools: [
          T('study_categories', 'Sites — Study Categories', 'The reference corpora this workspace can design against: category, sites studied, source (seed / re-study / edited brief) and the last study\'s capture cost. The system seed (roofing, from the Dec 23 trial) shows until the workspace stores its own.', ['project']),
          T('study_brief', 'Sites — Study Brief', 'The stored pattern brief for a category: measured signal counts, the recurring section order, and the rules — including the hard rule that only patterns are borrowed, never a studied site\'s headline or copy.', ['project', 'category']),
          T('study_update_brief', 'Sites — Update Study Brief', 'Save an edited pattern brief for a category. Copy-on-write: the workspace gets its own brief; the system seed and other workspaces keep theirs.', ['project', 'category', 'brief_md']),
          T('study_restudy', 'Sites — Re-Study Category', 'Rebuild a category corpus from an explicit list of live site URLs (Firecrawl capture, ~$0.0063/site estimate) and distill a fresh brief. Explicit action only — generation never re-studies. Failed scrapes are reported; nothing is stored when every scrape fails.', ['project', 'category', 'urls']),
        ],
      }] : []),
    ],
  }] : []),
  ...(config.netlife?.enabled ? [{
    key: 'netlife',
    app: 'seo',
    title: 'Net Life',
    tagline: 'The personal layer: net worth and the wheel of life as dual heroes, the debt board, goals, budget, habits, commitments — per seat, never workspace-shared.',
    sections: [
      {
        title: 'Read',
        tools: [
          T('summary', 'Net Life — Summary', 'The dual heroes for THIS seat: net worth with top movers, wheel balance + flat spot, safe-to-spend, debt-free date, habits today, commitments due. Seat-scoped: the credential\u2019s own user only — no argument can name another seat.', ['project']),
          T('net-worth', 'Net Life — Net Worth', 'This seat\u2019s accounts, assets, liabilities and net worth, with snapshot movers.', ['project']),
          T('debt-plan', 'Net Life — Debt Plan', 'This seat\u2019s debt board priced by the pure payoff engine: strategy, payoff order, debt-free date, total interest, interest saved vs minimums-only.', ['project']),
          T('goals', 'Net Life — Goals', 'This seat\u2019s goals with saved vs target and dates.', ['project']),
          T('budget-status', 'Net Life — Budget Status', 'This seat\u2019s budgets for the month: spent, remaining, and safe-to-spend.', ['project']),
          T('habits-today', 'Net Life — Habits Today', 'This seat\u2019s habits with forgiving streaks (freeze/skip hold the chain; previous best kept beside a break).', ['project']),
          T('wheel', 'Net Life — Wheel of Life', 'This seat\u2019s eight segment ratings, balance and flat spot.', ['project']),
          T('health-today', 'Net Life — Health Today', 'This seat\u2019s manual health entries for today plus the latest value per metric.', ['project']),
          T('commitments-due', 'Net Life — Commitments Due', 'This seat\u2019s commitments due in 30 days and open to-dos.', ['project']),
          T('subscriptions', 'Net Life — Subscriptions', 'This seat\u2019s subscription inventory with monthly/yearly burn.', ['project']),
        ],
      },
      {
        title: 'Record',
        tools: [
          T('log-habit', 'Net Life — Log Habit', 'Record a habit state for this seat (done/frozen/skipped/missed). A freeze spends one of the habit\u2019s freezes.', ['project', 'habit_id']),
          T('log-health', 'Net Life — Log Health', 'Record one manual health metric for this seat (weight, sleep hours, BP, glucose, mood, energy…).', ['project', 'metric', 'value']),
          T('log-transaction', 'Net Life — Log Transaction', 'Record one transaction for this seat against its own account/category (negative = spend).', ['project', 'amount_cents']),
          T('add-todo', 'Net Life — Add To-Do', 'Add a to-do to this seat\u2019s own list.', ['project', 'title']),
          T('complete-todo', 'Net Life — Complete To-Do', 'Mark one of this seat\u2019s to-dos done.', ['project', 'todo_id']),
          T('wheel-rate', 'Net Life — Rate Segment', 'Rate one wheel segment (1–10) for this seat; returns the new balance and flat spot.', ['project', 'segment', 'satisfaction']),
        ],
      },
    ],
  }] : []),
  // Grow Classic parity (2026-12-20): the Classic twin of the ROS Grow hub (/ros/grow).
  // Every page is a thin Classic mount over the SAME service module the ROS route calls
  // (business-journey.js, launch-studio.js, territory-store.js, stock-room.js, …) — no
  // duplicate logic. Handlers: src/tools/grow-*.js. Gating mirrors each ROS surface:
  // owner-facing pages check the owner role in the handler, exactly as the ROS routes do.
  {
    key: 'grow',
    app: 'seo',
    title: 'Grow',
    tagline: 'The owner growth desk: journey, launch, territories, stock, campaigns and the scorecard — the Classic twin of the ROS Grow hub.',
    sections: [
      {
        title: 'Grow hub',
        tools: [
          T('hub', 'Grow Hub', 'Every Grow workflow in one directory, grouped the way the ROS Grow hub groups them: business setup, search and leads, team and finances.', ['project'], { source: 'RankHub database' }),
        ],
      },
      {
        title: 'Business setup',
        tools: [
          T('launch', 'Launch Studio', 'The launch studio: market research study, business brief, brand kit, a generated multi-page website with preview, approval, site.zip export and save-as-site into CRM. The Classic twin of /ros/grow/launch over the same launch-studio service.', ['project'], { source: 'RankHub database' }),
          T('journey', 'Business Journey', 'The owner lifecycle: 7 stages from Solo to Sold, 34 milestones, the procedures library, hire and deal calculators, sale-transition work tabs with settlement gating, the evidence panel and the readiness summary. Owner only. The Classic twin of /ros/grow/journey over business-journey.js.', ['project'], { source: 'RankHub database' }),
          T('licenses', 'Licenses & Permits', 'Contractor licensing offices, renewal dates and reminders, with calendar and register exports. The Classic twin of /ros/grow/licenses over license-store.js.', ['project'], { source: 'RankHub database' }),
        ],
      },
      {
        title: 'Search and leads',
        tools: [
          T('report', 'Search Performance Report', 'The agency report: rankings, competitor shifts and a printable monthly action plan. The Classic twin of /ros/grow/report over readAgencyReport.', ['project'], { source: 'RankHub database' }),
          T('website-health', 'Website Health', 'Per-site checks with a fix queue tracked by due date and evidence. The Classic twin of /ros/grow/website-health over website-actions.js.', ['project'], { source: 'RankHub database' }),
          T('market', 'Competitor Changes', 'The monthly local-search coverage comparison with saved monthly reports. The Classic twin of /ros/grow/market over market-history.js.', ['project'], { source: 'RankHub database' }),
          T('market-review', 'Monthly Market Review', 'The monthly territory + campaign owner review, read against the resource roster. The Classic twin of /ros/grow/market-review over market-review.js.', ['project'], { source: 'RankHub database' }),
          T('territories', 'Territory Board', 'Neighborhoods ranked by local search movement, competitor company signals, per-area campaign overlay, crew roster allocations and play-a-turn actions. The Classic twin of /ros/grow/territories over territory-store.js.', ['project'], { source: 'RankHub database' }),
          T('benchmark', 'Market Benchmark', 'The benchmark panel linked from the Territory Board. The Classic twin of /ros/grow/benchmark over market-benchmark.js.', ['project'], { source: 'RankHub database' }),
          T('companies', 'Company Profiles', 'Competitor profiles: dated signals, public roles, office markets and permit activity. The Classic twin of /ros/grow/companies over company-profiles.js. Not CRM companies.', ['project'], { source: 'RankHub database' }),
          ...(config.leadBuilder ? [
            T('lead-builder', 'Lead Builder', 'Plain-English campaign brief → a quoted, cost-capped, segmented lead list: local businesses split by signal (website, rating band, review band) with people-by-role contacts where a provider is connected — person fields read missing until one is, never invented. Actions: create-campaign (stores the spec + quote; a run never starts without a cap), quote, run (fetch → segment → dedupe in-run and against the CRM → per-record cost ledger that hard-stops at the cap), push-crm (contacts + Call List deals with segment × role tags; city/state parsed from the record address — only unambiguous trailing "City, ST ZIP" patterns, never guessed), backfill-contact-locations (fills empty city/state on already-pushed tagged contacts from their linked record addresses via the CRM write path; fills-only-empty, idempotent). Every list is stamped NOT OUTREACH-READY until the DNC/consent scrub; this tool never sends anything.', ['project'], { source: 'DataForSEO (own key) + adapter catalog' }),
          ] : []),
        ],
      },
      {
        title: 'Team and finances',
        tools: [
          T('strategy', 'Strategy Turns', 'Step-by-step market growth moves: choose role and target, reserve time and money, review results, unlock decisions. The Classic twin of /ros/grow/strategy over strategy-turns.js.', ['project'], { source: 'RankHub database' }),
          T('campaigns', 'Growth Campaigns', 'Market-round campaigns: choose a market, cap hours and costs, measure return per round. The Classic twin of /ros/grow/campaigns over campaign-store.js. Not CRM email/SMS campaigns.', ['project'], { source: 'RankHub database' }),
          T('resources', 'Resource Board', 'Crew, gear and supply coverage by service area; allocations feed Territories and the Stock Room. The Classic twin of /ros/grow/resources over strategy-resources.js.', ['project'], { source: 'RankHub database' }),
          T('fleet', 'Fleet Readiness', 'Vehicles, renewals, service intervals and downtime. The Classic twin of /ros/grow/fleet over fleet-service.js.', ['project'], { source: 'RankHub database' }),
          T('fence', 'Fence Estimator', 'Linear-foot, gate and corner fence takeoff estimator with pricing and CSV. The Classic twin of /ros/grow/fence over the shared fence-math.', ['project'], { source: 'RankHub database' }),
          T('stock', 'Stock Room', 'Supply planning and receiving: supplier sources, purchase orders with partial receiving and late flags, reorder forecasts and territory allocations. The Classic twin of /ros/grow/stock over stock-room.js.', ['project'], { source: 'RankHub database' }),
          T('scorecard', 'Weekly Scorecard', 'The 13-week owner scorecard: assign goals, check weeks, resolve missed targets. The Classic twin of /ros/grow/scorecard over loadWeekly.', ['project'], { source: 'RankHub database' }),
          T('production', 'Production Efficiency', 'Crew pace, hours and output; late tasks, blockers and stalled jobs. The Classic twin of /ros/grow/production over the production review service.', ['project'], { source: 'RankHub database' }),
          T('hiring', 'Hiring Forecast & Training', 'Staffing versus waiting and subcontracting against 12 months of cash flow, plus the training and certification matrix. The Classic twin of /ros/grow/hiring over hiring-model.js.', ['project'], { source: 'RankHub database' }),
          T('board', 'Business Health Board', 'The boardroom: owner filings, decisions, business value and diligence items, with calendar export. The Classic twin of /ros/grow/board over ros-boardroom.js.', ['project'], { source: 'RankHub database' }),
          T('learn', 'Learn', 'The Grow training surface: paths, challenges and progress. The Classic twin of /ros/grow/learn.', ['project'], { source: 'RankHub database' }),
        ],
      },
    ],
  },
];

export const SETTINGS_PAGES = [
  { slug: 'workspace', title: 'Workspace' },
  { slug: 'company', title: 'Company', href: '/settings/company' }, // lane I (331): profile, preferences, share defaults
  { slug: 'members', title: 'Members' },
  { slug: 'team-access', title: 'Team across workspaces', href: '/settings/team-access' }, // W1.6 GHL-118: one team, a role per sub-account
  { slug: 'security', title: 'Security', href: '/settings/security' }, // W1.6: ownership transfer, support access, login-as history
  { slug: 'sso', title: 'Single sign-on', href: '/settings/sso' }, // W1.7 D-A1-125: the owner's OIDC provider (Entra ID, Okta)
  { slug: 'language', title: 'Language', href: '/settings/language' }, // W1.7 D-A1-101: platform language, outbound language
  { slug: 'plan', title: 'Plan & usage' },
  { slug: 'apps', title: 'Apps' }, // program P1: the five apps and their status
  { slug: 'connectors', title: 'Connectors' },
  { slug: 'api-keys', title: 'API & MCP' },
  { slug: 'projects', title: 'Projects' }, // BUG-057: owner-only Delete test project
  { slug: 'profile', title: 'Public profile' }, // migration 813: the /pros/<domain>/ business profile editor (owner only)
  { slug: 'export', title: 'Data export' }, // R5b (261): owner-only whole-account export
  { slug: 'agency', title: 'Agency', href: '/agency' }, // lane 15 (304-305): sub-accounts, snapshots, SaaS plans, rebilling, affiliates, white-label
  { slug: 'developer', title: 'Developer apps', href: '/settings/developer' }, // lane 15 (306): OAuth apps and installed apps
  { slug: 'domains', title: 'Domains', href: '/settings/domains' }, // lane 15 (304): custom domains, ownership proven by a TXT record
  { slug: 'scoring', title: 'Lead scoring', href: '/settings/scoring' }, // lane 15 (307)
  { slug: 'tracking', title: 'Tracking script', href: '/settings/tracking' }, // lane 15 (307): external tracking script and form capture
  { slug: 'labs', title: 'Labs', href: '/settings/labs' }, // lane 15: feature opt-ins
  { slug: 'whatsapp', title: 'WhatsApp', href: '/settings/whatsapp' }, // lane 15 (307)
];

// Old URL slugs from before the Semrush / GoHighLevel naming pass (2026-10-03). Old tool keys still resolve
// everywhere (pages, REST, MCP, handler registry); an old page URL answers with a 301 to the new one.
export const SLUG_ALIASES = {
  'seo/keyword-explorer': 'seo/keyword-magic-tool',
  'seo/authority-rank': 'seo/authority-score',
  'crm/follow-ups': 'crm/tasks',
  'crm/pipelines': 'crm/opportunities',
  'crm/lead-forms': 'crm/forms',
  // Factory × GTM merge (2026-12-24, Marcos: "merge them into one thing
  // rather than two"): the GTM Harness is the App Factory's Launch stage
  // now, so its home is the Apps toolkit beside apps/factory. The old
  // key resolves everywhere the other aliases do.
  'grow/gtm-harness': 'apps/gtm-harness',
};
// Property Management became its own app on 2026-10-12 (Marcos): its pages moved from /field/<slug> to /pm/<slug>.
// The old keys resolve everywhere SLUG_ALIASES do (a page GET answers 301 with the query kept; JSON, CSV and POST answer
// in place; REST and MCP tool names; the handler registry), so bookmarks and links inside sent documents keep working.
export const PM_PAGES = ['properties', 'property', 'units', 'unit', 'maintenance', 'maintenance-request', 'approvals', 'inspections', 'inspection', 'turns', 'leases', 'lease', 'rent-roll'];
export const PM_MOVED = Object.fromEntries(PM_PAGES.map((s) => [`field/${s}`, `pm/${s}`]));
// Toolkits whose pages run on the Field job engine (jobs, work orders, the Job Log): the BUG-002 job-id gate and the
// Field money net (#83) apply to each. Property Management moved its pages out of Field, not off the engine.
export const JOB_ENGINE_TOOLKITS = new Set(['field', 'pm']);
export function canonicalKey(key) {
  return SLUG_ALIASES[key] || PM_MOVED[key] || key;
}

export function findToolkit(key) {
  return TOOLKITS.find((t) => t.key === key) || null;
}

export function findTool(toolkitKey, slug) {
  [toolkitKey, slug] = canonicalKey(`${toolkitKey}/${slug}`).split('/');
  const tk = findToolkit(toolkitKey);
  if (!tk) return null;
  for (const s of tk.sections) {
    const t = s.tools.find((x) => x.slug === slug);
    if (t) return { toolkit: tk, section: s, tool: t };
  }
  return null;
}

export function allTools() {
  const out = [];
  for (const tk of TOOLKITS) for (const s of tk.sections) for (const t of s.tools) out.push({ toolkit: tk.key, ...t, path: `/${tk.key}/${t.slug}` });
  return out;
}

export function toolPath(toolkitKey, slug) {
  return `/${toolkitKey}/${slug}`;
}

// Which app (shell skin) a page belongs to. Three apps share one login: seo (Semrush-class toolkits),
// crm (GoHighLevel-class) and field (Roofr / JobNimbus / CompanyCam-class). Spec: docs/superpowers/specs/2026-10-03-three-app-skins-design.md
// Six apps, one login (program P1, 2026-10-07): seo, crm, field as before, plus concierge (TrnKey-class moves), books
// (QuickBooks-class ledger) and, since 2026-10-12, pm (Property Management, its own app). A workspace sees only the apps
// in workspace_apps (src/entitlements.js); the switcher locks the rest. Spec: docs/superpowers/specs/2026-10-07-platform-apps-verticals-design.md
export const APPS = ['seo', 'crm', 'field', 'concierge', 'books', 'pm'];
const SEO_ONLY = new Set(['overview', 'onboarding', 'actions']);

export function appOf(path, fallback = 'seo') {
  const fb = APPS.includes(fallback) ? fallback : 'seo';
  if (String(path || '').split('?')[0] === '/notes') return 'notes';
  const first = String(path || '').split('?')[0].split('/').filter(Boolean)[0];
  if (!first) return fb;
  const seg = first.toLowerCase();
  if (SEO_ONLY.has(seg)) return 'seo';
  const tk = findToolkit(seg);
  return tk ? tk.app : fb;
}

export function toolkitsFor(app) {
  return TOOLKITS.filter((t) => t.app === app);
}

// Each app's entry route, explicit: a slug-based guess picked /field/dashboard once Field gained a Dashboard tool,
// but the Field entry is the job board.
const APP_HOME = { seo: '/seo/dashboard', crm: '/crm/dashboard', field: '/field/board', concierge: '/concierge/home', books: '/books/home', pm: '/pm/home' };
export function appHome(app) {
  return Object.prototype.hasOwnProperty.call(APP_HOME, app) ? APP_HOME[app] : '/seo/dashboard';
}

// ---- r11-seo ----
// BQ-07: Organic Traffic Insights reads the project's own Google connection, the same one the Traffic pages use. The
// old blurb ("Needs the Google connector.") read as an error on projects where GA4 and Search Console already work.
{
  const found = findTool('seo', 'traffic-insights');
  if (found) found.tool.blurb = "Search Console clicks and GA4 organic sessions merged per landing page, from this project's Google connection.";
}
// ---- end r11-seo ----
// ---- seo-indexing ----
// SEO > Indexing (IndexNow and Search Console URL Inspection). Each entry shows only when its own flag is on, so with the
// flags off the navigation is exactly as before (SEO_INDEXNOW, SEO_URL_INSPECTION; both default off).
{
  const seo = findToolkit('seo');
  const indexing = [
    ...(config.seo?.indexnow ? [T('indexnow', 'IndexNow', 'Send changed URLs from the project domain to Bing, Yandex and Yep. RankHub makes the key; you host the key file on your site, and RankHub checks it before each send. Owner or admin sends.', ['project'], { source: 'IndexNow engines and the key file on your site' })] : []),
    ...(config.seo?.urlInspection ? [T('url-inspection', 'URL Inspection', 'What Google last saw for a URL on the project verified Search Console property: index verdict, coverage, last crawl, the canonical it chose and mobile usability. Read only; one answer per URL per day.', ['project'], { source: 'Google Search Console URL Inspection API' })] : []),
  ];
  if (indexing.length) seo.sections.push({ title: 'Indexing', tools: indexing });
}
// ---- end seo-indexing ----
// ---- r13-crm ----
// GHL #5 Manual Actions (Conversations), GHL #31 Contracts (Payments), GHL #85 Audit Log (Reporting). Campaigns gains the
// block builder, saved email templates and click stats (same /crm/campaigns page). The phone More sheet follows these
// sections, so each new page sits in exactly one group.
{
  const crm = findToolkit('crm');
  const sec = (title) => crm.sections.find((s) => s.title === title);
  sec('Conversations').tools.push(T('manual-actions', 'Manual Actions', 'Your queue of call, SMS and email to-dos that workflows assign to you, with the contact, a script and a due time. Mark each Done or Skip; nothing is dialled or sent from RankHub.', ['project'], { source: 'own CRM records + workflows' }));
  sec('Payments').tools.push(T('contracts', 'Contracts', 'Contract templates with merge fields (service agreements), a contract per contact signed on this device (drawn signature, typed name, I agree), the contract PDF and a completion certificate with the signer, time, IP fingerprint and document SHA-256. W6.3: send a contract for signature by email, text or link (the signer opens their own page; draw or type as the template allows; links expire), files on a template or contract, a content library of reusable blocks, signing settings and wording, team alerts and an expiry warning, deal tokens in templates. Nothing is sent while Outbound email or texting is off.', ['project'], { source: 'own CRM records' }));
  sec('Reporting').tools.push(T('audit-log', 'Audit Log', 'Owner and admin only: every recorded change in the workspace (CRM records, members and roles, settings, workflows and the Job Log) with filters by user, type, project and date, and a CSV export. Commission amounts follow the Job Log privacy rule.', ['project'], { source: 'own activity records' }));
  const camp = sec('Marketing').tools.find((t) => t.slug === 'campaigns');
  if (camp) camp.blurb = 'Email campaigns built from blocks (heading, text, button, image, divider, spacer, cleaned HTML) with a desktop and phone preview, a merge-field check and saved templates, plus SMS campaigns. Preview who is eligible, then freeze the audience into one draft per contact. Nothing is sent while Outbound email is off; open and click counts show what happened to the drafts.';
}
// ---- end r13-crm ----
// ---- journey ----
// Spec 2026-10-04-one-journey §6-7: plain names (labels only; URLs, slugs and table names unchanged), the GoHighLevel
// name kept in `aka` for the Ctrl+K palette and trained staff; a "Tools" group; tools that only act when sending is on.
{
  const crm = findToolkit('crm');
  const RENAME = { opportunities: 'Leads and quotes', conversations: 'Messages', reputation: 'Reviews', attribution: 'Where leads come from', launchpad: 'Setup' };
  for (const s of crm.sections) {
    for (const t of s.tools) {
      if (!RENAME[t.slug]) continue;
      const old = t.title;
      t.aka = t.aka ? `${t.aka}, ${old}` : old;
      if (s.title === old) s.title = RENAME[t.slug];
      t.title = RENAME[t.slug];
    }
  }
  const TOOLS = ['trigger-links', 'qr-codes', 'url-redirects', 'custom-fields'];
  const moved = [];
  for (const slug of TOOLS) {
    for (const s of crm.sections) {
      const i = s.tools.findIndex(t => t.slug === slug);
      if (i >= 0) { moved.push(s.tools.splice(i, 1)[0]); break; }
    }
  }
  for (let i = crm.sections.length - 1; i >= 0; i--) if (!crm.sections[i].tools.length) crm.sections.splice(i, 1); // in place: other modules hold this array
  crm.sections.push({ title: 'Tools', tools: moved });
  for (const slug of ['conversations', 'campaigns', 'workflows']) { const f = findTool('crm', slug); if (f) f.tool.needsSend = true; }
}
// ---- end journey ----
// ---- lane B (GHL parity, 2026-11-13) ----
// Jobs > Requests (D-A2-135, D-A2-048): only with CRM_FIELD_REQUESTS=1, right after the Job Board. Off, the menu is as before.
if (config.crm?.fieldRequests === true) {
  const jobs = findToolkit('field').sections.find((s) => s.title === 'Jobs');
  const at = jobs.tools.findIndex((t) => t.slug === 'board');
  jobs.tools.splice(at + 1, 0, T('requests', 'Requests', 'Customer requests for a visit, from your public request page or typed by your team: who asked, where, which service and when suits them. Turn one into a job (the customer is matched by email or phone, picked from your contacts, or added; the same contact and deal automations as New job run, so a workflow you built on a new contact can message them) or archive it with one of your reasons; an archived request can be opened again. Making or archiving a request sends nothing by itself.', ['project'], { source: 'own job requests' }));
}
// ---- end lane B ----
