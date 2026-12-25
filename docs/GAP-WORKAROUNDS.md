# RankHub vs Semrush: open gaps and how to close them

Written 2026-10-02. Source: Marcos's gap list, plus live checks run today.

## 1. Data gaps (Semrush has it, we don't)

| Gap | Today | Cause, verified | How we close it | Cost | Status |
|---|---|---|---|---|---|
| **GBP insights** (calls, directions, views, searches) | Semrush Local only | Google **denied** API case 8-9012000041671 on 9/19. To qualify, the applying email must be an Owner/Manager of a listing verified **at least 60 days**, and the website URL must **exactly match** the URL on the profile. Live check today: still 429. | **A.** Reapply on or after **10/26**, as instructed in Google's email. Apply from the realty listing (the older one) with the URL copied exactly from the profile. **B. Until then:** pull monthly insights from the GBP UI CSV export ("Download insights") into an importer page, with the same shape as the GSC links CSV import. **C.** Read GHL's GBP reporting if its API exposes it. | $0 | A: wait until 10/26. B: build. C: check. |
| **Directory listings** (Semrush pushes to about 56) | NAP tracker only checks | Push networks (Yext/Uberall-type) are paid resellers | **A.** Free primary sources we own directly: Bing Places, Apple Business Connect, Foursquare, Data Axle, Yelp, Facebook, BBB, Nextdoor, Angi, Houzz. These feed most of the 56. **B.** Add a **Citations** page that checks each directory by SERP lookup (`"<name>" site:<directory>`) and tracks NAP drift. **C.** Optional: BrightLocal one-time citation build (about $2–3 per site, no subscription). | $0 (C: about $100–150 once) | build B |
| **Backlink depth** (CRR: Semrush 295 vs us 6) | DataForSEO index + Bing + OPR + Moz harvest | Different index. Semrush counts every link, many from the same domain. DataForSEO reports what it has crawled. | **A. Ahrefs Webmaster Tools.** Free, and shows Ahrefs' full backlink data for sites we verify (all of ours). Import by CSV. **B.** GSC Links report export, already importable. Now automatable since the OAuth is live. **C.** Bing Webmaster inbound links API (key already in). **D.** Semrush MCP (`backlinks_research`) is connected in Claude. Use it for competitor checks while the trial lasts, then export. **E.** Merge all sources into one deduplicated table so the count is the union, not a single index. | $0 | build A, C, E |
| **Competitor traffic** (Semrush buys clickstream panel data) | Rank × volume estimate (DataForSEO `bulk_traffic_estimation`) | Panel data is sold, not crawled. There is no free equivalent. | Accept an estimate, labeled "estimate". Improve it: use **local** volumes (row 2 below) and our own measured CTR curve from GSC (real CTR by position for our sites) in place of a generic curve. Calibrate against our own GA4 sessions to show the error band. | $0 | build after local volume |

## 2. Build next, in order

| # | Feature | How | Blocker |
|---|---|---|---|
| 1 | **Google sign-in (GSC + GA4)** | ✅ Connected 10/02. GA4 "days" bug and per-project site mapping are in the partials build. | deploy |
| 2 | **Lexington / Richmond search volume** | DataForSEO `keywords_data/google_ads/search_volume` **is Google Keyword Planner data** and takes city locations (`Lexington,Kentucky,United States`, `Richmond,Kentucky,United States`). We use only Labs today, which is country-level. **This closes the Keyword Planner gap without a developer token.** | none (about $0.05 per 1,000 keywords) |
| 3 | **Google AI Mode + ChatGPT as users see it** | DataForSEO `serp/google/ai_mode` (the AI Mode results page) and `ai_optimization/chat_gpt/llm_scraper` (the ChatGPT web UI with sources, not the raw API). We use the `llm_responses` API today. | balance |
| 4 | **Publish to WordPress + notify search engines** | WP REST with the existing app passwords (parsed with `load_secrets`; values have spaces). Then IndexNow (key file at web root) and the GSC sitemap ping. Publish gate stays on. | none |
| 5 | **Map rankings 4 → 20** | `serp/google/maps/live/advanced` with `depth: 20`. Show the full map pack depth on the grid, not just the top 3 or 4. | balance **Flag 10/02 review: already built.** `src/tools/local.js:653-660` calls `maps/live/advanced` with `depth: 20` and keeps ranks 1-20 per cell (`cell.results`). Remaining: the `local_finder` endpoint for the review-competitor tab (BACKLOG B98, P3). |
| 6 | **Rank alerts + audit issues → GHL tasks** | Rank-drop rule after each rank_check job → email (SMTP live). GHL `POST /contacts/{id}/tasks` or Opportunities for each audit issue, deduplicated by issue key. | GHL key per sub-account |

## 3. Things Semrush doesn't have

| Idea | How |
|---|---|
| **Keyword → leads → jobs → dollars** | GSC query → landing page. GHL contact source/UTM → landing page. Tally Roofing Books job + invoice → contact. Join on landing page + contact. Report revenue per keyword cluster. |
| **Listing pages from MLS** | FlexMLS IDX feed → generated listing + neighborhood pages on acmeproperty.example (IDX display rules apply). FlexMLS MCP token is **expired today**, so a fresh token is needed. |
| **All brands × KY cities in one view** | One portfolio grid: brands (CRR, CPR, CPS, Realty, rank-and-rent) × cities (Richmond, Lexington, …). Cells show rank, map rank, traffic and leads. Projects table already holds the brands. |

## 4. Google Ads Keyword Planner (direct API)

There is no manager (MCC) account and no developer token. A new token gets **Explorer access**, and Google's access-levels page lists `KeywordPlanIdeaService` as **restricted** at Explorer. Keyword Planner needs **Basic access**, which is a separate application. Since row 2 delivers the same Google Ads data through DataForSEO, the direct API is **optional**. Steps if wanted: create a free Google Ads manager account → API Center → request a token → apply for Basic access.

## 5. Added from the 10/02 reviews

Source: `docs/review-2026-10-02/` (Einstein gap review, Semrush UI walk, BACKLOG.md). IDs are BACKLOG rows.

### New gaps and workarounds

| Gap | Today | How we close it | Cost | Status |
|---|---|---|---|---|
| **Branded vs non-branded traffic** (B10) | not split (`branded` 0 refs) | Tag ranked keywords that contain the brand name or domain token; split traffic on Organic Rankings Overview. Would have shown D-003 at a glance. | $0 | build |
| **Google update markers** (B11) | none | Static list of confirmed Google updates (Search Status Dashboard), drawn as markers on trend charts. | $0 | build |
| **Web-wide mentions** (B12, G213) | Google News only | DataForSEO `content_analysis` search + sentiment. Each unlinked mention becomes a link ask. | per call | build |
| **AI-bot crawl analytics** (B15) | robots table only | Parse Hostinger access logs for GPTBot, ChatGPT-User, OAI-SearchBot, PerplexityBot, ClaudeBot. First check that the logs can be pulled. | $0 | check logs, then build |
| **Reviews beyond Google** (B13) | Google only | Semrush Review Management covers MGR while subscribed. For CRR/CPR: own fetch of Yelp/Facebook/BBB pages where allowed. | $0 | P2 |
| **Directory push** (B23) | check only | Semrush Local already has **56 directories connected** for MGR (UI walk). Do not build a push network while that subscription runs. | $0 | skip |
| **Brand-voice profile** (B47) | none | Saved per-project voice (tone, banned words, brand rules from OUTPUT.md) fed to every Claude content lane. | $0 | build |
| **Claims register in generators** (B80) | `data/facts.json` used by `src/harvest/qa.js` only | Run the same facts check on Content outputs before the publish gate. | $0 | build |

### Contradictions with verified facts (flagged, not overwritten)

| Where | Says | Verified fact | Action |
|---|---|---|---|
| Einstein §1.2, §3.5 row 84, §4c | GBP API "still 429, allowlist pending" | Google **denied** case 8-9012000041671 on **9/19**; reapply on or after **10/26** (§1 above) | Einstein text is stale; this file wins |
| `docs/GAP-AUDIT.md` "Needs Marcos" | GBP Insights/Updates "waiting on Google's API allowlist" | same: denied 9/19, reapply on or after 10/26 | GAP-AUDIT cell left as is; flagged here for the next GAP-AUDIT edit |
| Einstein §1.2, §4a-1, §7.6 #1 | Google OAuth (#11) still open; GA4/GSC pages gated | §2 row 1: connected 10/02; GA4 fix + per-project mapping merged (PR #4, migration 037) | Live render of the GA4 pages is still unverified (BACKLOG B41, B42) |
| §2 row 5 (this file) | Map rankings 4 → 20 needs building | Built: `src/tools/local.js:653-660` | flagged in place |
| Einstein §7.2 row 162 | Media Lists AI suggestions MISSING | Built: G210, `suggestedOutlets` in `src/tools/pr.js:453` | Einstein row is wrong |
| Einstein §3.1 row 5 | DO history only from 9/29 | `historical_rank_overview` backfill exists (`src/tools/seo-domain.js:39,232`) | Einstein row is stale |
| Einstein §1.4, §5 vs §2 row 2 (this file) | Einstein: Google Ads `search_volume` taking city codes is ASSUMED, untested. This file states it as fact | Not yet tested | Treat as unverified until the `local-volume` branch runs a real city call |
| UI walk vs PENDING-MARCOS #14 | Walk: CallRail **Active** in his Semrush App Center ($125/mo list). PENDING #14: no CallRail account | unknown | ⚡ Marcos to confirm. If the account exists, its API key fills "calls next to rankings" (B67) |
| UI walk vs PENDING-MARCOS #5 / README | Walk: paid Semrush plan (Pro-tier SEO, Local 1 location, AI visibility on ChatGPT); only the Social toolkit is a trial, ending **Oct 8**. PENDING #5 / README: free plan | walk is the newer, direct observation | §1 row 3-D here says "while the trial lasts"; for SEO/backlinks it is a subscription, not a trial |
| UI walk vs memory (GBP: hide home address) | Semrush Local location for Acme Property Group uses a **Beattyville street address**, syndicated to ~56 directories | memory rule: hide the home address on GBP | ⚡ Marcos to confirm the address is meant to be public before more directories copy it |
| Einstein §6 | `docs/project/STATE.md` "Not deployed"; README "88 tool pages"; BUILD-REPORT/GAP-AUDIT call the Anthropic key a placeholder | healthz 10/02: 103 tools, 20 migrations; PENDING 9/30: Anthropic, SMTP, Meta done | stale docs, not fixed in this PR |
