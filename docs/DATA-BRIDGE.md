# Data bridge — closing the DataForSEO ↔ Semrush gap

Marcos, 2026-09-29: "DataForSEO is not as robust as Semrush; we need to bridge that gap." This is the plan. Measured facts are in `DISCOVERIES.md` (D-001, D-005, D-007, D-008).

## Where DataForSEO is weaker (measured) and where it is not
| Area | Semrush | DataForSEO | Verdict |
|---|---|---|---|
| Backlinks, small local domains | 295 / 101 ref domains (CRR) | 6 / 6 | **weak** — index depth |
| Organic keywords per domain | 211 (MGR), 23 (CRR) | 166, 5 | slightly thinner, same order |
| Keyword volume / KD / CPC / intent | Semrush db | Labs (Google Ads-based) | equal; our KD explains itself |
| Live SERP by city | paid "location update" | live SERP any coordinates, $0.002 | **stronger** |
| Local Pack / Maps grid | Map Rank Tracker (paid add-on) | serp/google/maps by coordinate, $0.003 | equal, cheaper |
| GBP profile data / reviews | Listing Mgmt (paid) | business_data my_business_info/updates/reviews | equal for reads |
| Site audit | 100 pages free / 20k paid | own crawler, 2,000 pages | equal |
| Traffic estimates (.Trends) | panel-based | none | **missing** |
| AI visibility (ChatGPT/Gemini/AI Overviews mentions) | AI Toolkit | ai_optimization endpoints (LLM mentions) partial | partial |
| Trend history (12–24 months) | yes | Labs historical_rank_overview / historical_serp | equal after backfill |

## The bridge: one metric, several sources, best-available wins
RankHub gets a **source ladder per metric**. Each block shows which rung answered and why (already the house style: source + fetched-at + cost).

### B1 Our own properties → first-party data (free, authoritative)
- **Google Search Console API** (after Marcos's consent #11): queries, pages, clicks, impressions, CTR, position, **links (internal + external, top linking sites)**, sitemaps, URL inspection (index status). This replaces DataForSEO for *our* rankings and links and is the ground truth Semrush cannot see.
- **GA4 Data API** (same consent): sessions, channels, landing pages, conversions → Traffic toolkit for our sites.
- **Bing Webmaster Tools API** (free key, needs Marcos to add the sites): inbound links, crawl issues, keyword data for Bing.
- **GBP** (Business Profile API once allowlisted; DataForSEO Business Data until then): profile fields, posts, reviews, insights.
- **Own crawler + own rank tracker** (built): audits and daily positions for the tracked keyword set at city level.

### B2 Competitors' links → a second index beside DataForSEO
Options, cheapest first. Pick one in PENDING #15:
1. **OpenPageRank API** (free, 10k req/day): domain authority for every referring domain and competitor → fills the "authority histogram" and Com. Level ranking without DataForSEO cost.
2. **Moz Links API** (free tier 2,500 rows/mo; paid from $99): link counts, DA/PA, top linking domains per competitor. Good enough for "who links to the top-10".
3. **Majestic** / **Ahrefs API** (paid, deeper) only if link building becomes a sold service.
4. Semrush itself via its MCP/API (needs a paid plan; Marcos declined 9/29). Keep the door open: `integrations/semrush.js` stub reads `SEMRUSH_API_KEY` if ever present.
RankHub merges: union of referring domains across sources, de-duplicated by root domain, each row tagged with its source(s). Counts are shown as "≥ N (DataForSEO ∪ Moz)".

### B3 Traffic estimates (Semrush .Trends) → model, not purchase
Estimated visits = Σ over ranked keywords (volume × CTR-curve at position) — the same model Semrush uses for "organic traffic"; it already exists in RankHub (etv). For non-organic channels use GA4 for our sites and show "n/a, needs first-party data" for competitors instead of buying a panel.

### B4 Keywords → widen the ideas funnel
DataForSEO Labs (suggestions, ideas, related) + **Google Autocomplete** (serp/google/autocomplete, $0.0002) + **People Also Ask** from the live SERP + **Google Trends** (keywords_data/google_trends) + Search Console queries we already rank for. The Localize toggle (G23) multiplies seeds by our cities/ZIPs; Relevance (G22) keeps DataForSEO's broad ideas on-topic. This beats Keyword Magic's Topics rail for local businesses.

### B5 AI visibility → run the prompts ourselves
For each tracked prompt ("best roofer in Richmond KY"), call Claude (key #9), OpenAI and Gemini APIs on a schedule, parse mentions/citations, store them. Cost per prompt per model ≈ $0.002. DataForSEO ai_optimization endpoints supplement for AI Overviews. Semrush's AI toolkit is a $99/mo add-on for the same thing.

### B6 Freshness
Semrush refreshes monthly (databases) / daily (Position Tracking). RankHub: Labs weekly, live SERP daily for tracked keywords, backlinks 30 days, GSC daily. Every block already states fetched-at.

## Order of work
1. GSC + GA4 connection (blocked on consent #11) — biggest single upgrade, free.
2. OpenPageRank for authority histograms (no key needed beyond a free signup — Marcos click) — 1 day.
3. Bing Webmaster API key — Marcos click, then 1 day.
4. Moz free tier for competitor links — Marcos signup, then 2 days.
5. AI-visibility prompt runner — blocked on #9 (Anthropic key), then 2 days.
6. Semrush adapter stub — 1 hour, dormant.

Each item, when done, gets a `done` row in DISCOVERIES.md and its source appears in the block footers.
