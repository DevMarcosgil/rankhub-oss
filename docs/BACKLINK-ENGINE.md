# Backlink engine: our own link scraper (2026-10-02)

Marcos, 10/02: build RankHub's own backlink scraper, with looser limits than usual.

## Why

- Semrush API units ran out on 10/02 (both competitor passes hit the wall).
- DataForSEO's index shows 6 links for acmeroofing.example (D-001). Semrush showed 295, but every link Semrush found for our 4 sites is spam except kyrealtors.com and growthzoneapp.com for the realty site (PR #8 classification).
- So neither index tells us what we need: which real pages link to us, which mention us without a link (outreach targets), and which pages link to 2+ competitors but not to us.

The engine answers those three questions by **finding candidate pages** (search operators, free first-party sources, Common Crawl, a paid seed for competitors) and then **visiting every candidate page** to confirm whether a link to the target is really there.

## Pipeline

```
targets (ours + competitors)
  -> discover   search variants (Google + Bing via DataForSEO SERP), Bing WMT, GSC CSV, Common Crawl,
                DataForSEO backlinks (competitors, paid seed), Semrush CSV / top-10 imports
  -> backlink_sources  one row per (target, candidate URL, origin), with the query that found it
  -> verify     fetch each candidate page politely, parse every <a>, match the target host
  -> classify   ok / review / spam (only clear cases are spam)
  -> backlinks  one row per (target, source URL): href, anchor, rel, HTTP status, status, first/last seen
  -> UI         Backlinks + Referring Domains tabs, Competitor Backlinks page, intersect
```

Code lives in `src/backlinks/`:

| File | Job |
|---|---|
| `classify.js` | Spam classifier (pure, tested rule by rule) |
| `extract.js` | Link + mention extraction from HTML, thin-page detection, JS-light variants |
| `verify.js` | Verifier crawler: per-host scheduler, robots.txt, retries, redirects, fallback |
| `discover.js` | Query variants per target, SERP calls, candidate collection |
| `sources.js` | Bing Webmaster inbound links, GSC Links CSV, Semrush CSV, competitor top-10 seeds |
| `commoncrawl.js` | Common Crawl host graph: vertex lookup by range read, streaming edge scan |
| `intersect.js` | Competitor link-intersect from `data/backlinks/competitor-refdomains.json` |
| `store.js` | MySQL reads/writes for the three tables |
| `src/jobs/backlink_*.js` | Queue jobs: discover (paid, explicit Run only) and verify (free, weekly) |
| `src/tools/backlink-engine.js` | Tools + UI wrappers registered in the registry |

## 1. Mention discovery via search

For each target, `discover.queryVariants(profile)` builds the queries. The profile comes from the project
row plus the target's homepage (site name, `tel:` links, city), so it works for competitors too.

| Variant | Example (CRR) | Finds |
|---|---|---|
| domain in quotes, minus site: | `"acmeroofing.example" -site:acmeroofing.example` | pages that print or link the domain |
| brand + city | `"Acme Roofing" Richmond KY -site:acmeroofing.example` | citations, news, lists |
| brand + second city | `"Acme Roofing" Lexington KY -site:...` | same |
| brand + phone | `"(859) 555-0100" -site:...` (both formats) | NAP citations |
| brand + trade word | `"Acme Roofing" roof` / `"Acme Property Group" realtor` | trade directories |
| owner name | `"Workspace Owner" realtor`, `"Workspace Owner" roofing` | profiles, interviews |
| competitor + near me (intersect) | `"bigleagueroofers.com" Lexington -site:bigleagueroofers.com` | lists that name competitors; we check whether they link us |

Each variant runs on `serp/google/organic/live/regular` (depth 50) and `serp/bing/organic/live/regular`
(depth 50). Every organic URL that is not on the target's own host is a candidate. Social and search
hosts the verifier may not crawl (facebook.com, linkedin.com, etc.) are kept as candidates and their
status is `blocked` with the reason, not counted as live.

Cost: SERP calls are paid. They run **only** from an explicit Run (button or CLI) behind the spend gate:
the page shows the estimate first; the job is queued only after Confirm. Cached 7 days in `api_cache`.

## 2. Free sources

- **Bing Webmaster Tools inbound links.** Key env name: `BING_WEBMASTER_API_KEY` (read in
  `src/integrations/bing.js`; `src/config.js` does not carry it). `GetUrlLinks` returns linking page URLs
  + anchor for sites verified in the owner's Bing account. Ours only.
- **GSC Links CSV.** The Search Console API has no links endpoint (D-028). The existing import
  (`src/data/gsc-links.js`) stores linking *sites*; the engine also accepts the "Top linking pages" export
  (page URLs), which become candidates. Linking-site rows become domain-level seeds.
- **Semrush CSV.** Backlinks exports (`Source url`, `Target url`, `Anchor`, `Nofollow`) and referring
  domain exports (`Domain`) are importable for any target; the competitor `top10_refdomains` lists on the
  competitor branches are imported as domain-level seeds (origin `semrush_top10`).
- **Common Crawl.** See the verdict below.

### Common Crawl verdict (measured 2026-10-02)

Latest release: `cc-main-2026-jul-aug-sep` (crawls CC-MAIN-2026-30, -34, -39). Host graph: 245,776,589
nodes, 2,730,671,829 edges. Sizes from `Content-Length` on data.commoncrawl.org (all files answer
`Accept-Ranges: bytes`):

| File | Size |
|---|---|
| host vertices, 48 parts (id, reversed host) | 1.90 GB gz |
| host edges, 192 parts (from_id, to_id), sorted by from_id | 12.98 GB gz |
| host-t.graph (transpose BVGraph = inlinks) | 5.80 GB, no `.offsets` published (404) |
| host ranks | 4.85 GB gz |
| domain edges | 8.62 GB gz |

What works without a full download:
- **Vertex lookup by range read.** Vertex parts are sorted by reversed host. Reading the first 64 KB of
  each of the 48 parts (3 MB total) tells which part holds `com.Acme Roofing`; streaming that one part
  (about 40 MB, never written to disk) gives our vertex id.
- **Inbound edges need a full stream.** Edges are sorted by `from_id`, so finding every `to_id = ours`
  means streaming all 12.98 GB through gunzip and keeping only matching lines. Nothing is stored except the
  matches. The transpose graph would allow random access, but without published offsets it needs the full
  5.80 GB download plus the Java WebGraph library to build them.
- The host graph gives **hosts**, not pages. A hit means "some page on host X linked to our host in
  Jul-Sep 2026"; the verifier then needs a page URL, which the graph does not have.

Measured outcome for our 4 hosts is in `DISCOVERIES.md` (D-420). Verdict: the vertex lookup is cheap and
runs as part of the engine (`commoncrawl.lookupHosts`); the full edge scan is an opt-in CLI job
(`node scripts/backlink-commoncrawl.mjs --scan`) that streams, never writes the graph to disk, and stores
only matching host pairs under `A:\JARVIS\scratch\`. It is not on the weekly schedule.

## 3. Verifier crawler (core)

`verify.verifyCandidates(candidates, { target })` fetches each page and records whether a link to the
target exists.

Limits (loosened by Marcos, 10/02):

| Limit | Value |
|---|---|
| concurrent hosts | 4 |
| requests per second per host | 2 (500 ms spacing) |
| retries | 2 (on network error, 429, 5xx; 1 s then 2 s backoff) |
| timeout | 20 s |
| redirects followed | 5 |
| JS-light fallback | when the HTML is thin, try `/amp`, `?amp=1`, `?output=amp`, `?print=1`, and a `Cache-Control: no-cache` refetch |

Still enforced:
- robots.txt is fetched once per host and every `Disallow` that matches RankHubBot (or `*`) is honored:
  the row is stored as `blocked` with reason `robots.txt`.
- Honest User-Agent: `Mozilla/5.0 (compatible; RankHubBot/1.0; +https://ops.example.com/bot)`.
- One possible exception, OFF by default (D-473, D-474, 2026-11-14): Google search results now hide each page behind a
  `google.com/goto?url=...` link, and google.com/robots.txt disallows `/goto?`. Only with `GOTO_RESOLVE=on` does discovery send one request per
  link (at most 200 per run, 250 ms apart, RankHubBot user agent, the body never read, a 30-minute pause when Google
  pushes back) to learn which page the result was. The page itself is then crawled under the rules above. Whether this
  is turned on is Marcos's call (PENDING-MARCOS #31); without it, results become domain seeds.
- No login, paywall or CAPTCHA bypass. A 401/403, a login form, a paywall marker or a CAPTCHA page is
  recorded as `blocked` with the reason. No cookies, no headless browser, no proxies.

Link match: every `<a href>` (and `<link rel>` is ignored) is resolved against the final URL; it matches
when its host equals the target or ends with `.target`. Recorded: href, anchor text (or `[img] alt`),
rel tokens (nofollow / ugc / sponsored), HTTP status, final URL.

Statuses:

| Status | Meaning |
|---|---|
| `live` | page fetched, a link to the target is present |
| `lost` | was `live` before, page now has no link (or 404/410) |
| `mention-only` | page names the target's domain, brand or phone but has no link: **outreach target** |
| `absent` | page fetched, no link and no mention (kept for intersect candidates) |
| `blocked` | robots.txt, login, paywall, CAPTCHA or 401/403: not crawled, reason stored |
| `error` | timeout or network error after 2 retries |
| `unverified` | domain-level seed (Semrush top-10, GSC sites, Common Crawl host) with no page URL yet |

`first_seen` = first time the verifier saw the link live; `last_seen` = last time it saw it live.

## 4. Competitor link-intersect

Input: `data/backlinks/competitor-refdomains.json`, built by `scripts/backlink-intersect-import.mjs` from
`docs/competitors/*/competitors.json` and the realty CSVs on branches `competitors-realty-2026-10-02` and
`competitors-trades-2026-10-02` (Semrush top-10 referring domains per competitor, plus the DataForSEO top
10 for realty). For each of our sites, a referring domain that links to **2 or more** competitors in its
vertical and is not in our verified or imported links is an opportunity. Spam-class domains are dropped.
A sample is verified with the crawler: the competitor's homepage on the referring domain is not known, so
the sample checks the referring domain's pages found by search (`"<competitor domain>" site:<refdomain>`)
when a run is approved, otherwise the opportunity stays `unverified`.

## 5. Spam classifier (loosened)

Only clear cases are `spam`; anything borderline is `review`; the rest is `ok`. Each row stores the rule
that fired.

| Rule | Class |
|---|---|
| casino / betting / pharma / adult words in the source domain, URL or title | spam |
| `.shop` / `.xyz` (and `.top`, `.icu`, `.click`, `.buzz`) **with** a link-farm signal (100+ external links on the page, or a generated host like `abc123.xyz`) | spam |
| same TLDs without a link-farm signal | review |
| "free list" pages: free backlink / directory / SEO list in title or URL | spam |
| link sellers: "buy backlinks", "guest post" with a price, "sponsored post" with a price | spam |
| "write for us" or "guest post" without a price | review |
| SEO-stats scrapers: known hosts (sitelike.org, seo-revealed.club, bye.fyi, hypestat.com, ...) or "website worth / site stats / is it down" pages | spam |
| 300+ external links on one page, or a foreign ccTLD with no local relevance | review |
| everything else | ok |

## Storage (migration `050_backlink_engine.sql`)

050 does not collide: origin/main has up to 041, the API/MCP branch 040, the SaaS work 040-045, local volume
041, the backlinks PR #8 adds none.

- `backlink_targets`: the domains we track per project, `kind` = `own` or `competitor` (the "Add competitor"
  list), with label, brand, phone and where it was seeded from.
- `backlink_sources`: one row per (target, candidate URL, origin), with the query and engine that found it.
- `backlinks`: one row per (target, source URL): source_domain, href, anchor, rel, http_status, status,
  first_seen, last_seen, last_checked, origin (comma list), class, class_reason, note.
- `backlink_runs`: one row per discovery or verify run: counts, cost, timings.

## Jobs, spend and pages

- `backlink_discover` (paid): queued only by an explicit Run after the estimate is confirmed. Runs the
  SERP variants (and the DataForSEO backlinks seed for competitors), stores candidates, then queues
  `backlink_verify`.
- `backlink_verify` (free): crawls pending candidates in chunks (each tick stays inside the job budget),
  then re-queues itself 7 days later (dedupe key `blverify:<target>:<yyyy-mm-dd>`): weekly re-verify.
- Page loads read MySQL and `api_cache` only (D-402). They never call DataForSEO.

Tools registered:

| Key | Page |
|---|---|
| `seo/backlinks` | wrapped: adds tabs Live / Lost / Mentions / Unlinked mentions / Competitor intersect, with a source filter |
| `seo/referring-domains` | wrapped: adds the same tabs grouped by source domain |
| `seo/competitor-backlinks` | Competitor Backlinks: Add competitor, per-competitor table, filters, CSV, "links to them but not us" |
| `seo/backlink-engine` | Run page (estimate, confirm, job status, run log) |

All four answer `?format=json` and `?format=csv&table=N`, so the API/MCP layer (PR #3) reaches them
through the registry like every other tool.

## Competitor backlinks ("Add competitor", 10/02)

For a domain we do not own, Bing and GSC do not apply. Discovery uses:
1. search-operator mention discovery for the competitor's domain, brand and phone (same variants as ours);
2. the Common Crawl host graph (vertex lookup always; full edge scan only by CLI);
3. DataForSEO `backlinks/backlinks/live` with `mode: one_per_domain` as a paid seed (behind the spend gate);
4. Semrush CSV imports and the competitor branches' top-10 referring domains.

Then the verifier confirms each link. The page lists every link found with the same columns as ours and
offers the "links to them but not us" view.

## Budget for the live run (10/02)

DataForSEO cap: $3.00 total, checked against `GET /v3/appendix/user_data` before and after; the CLI
(`scripts/backlink-engine-run.mjs`) stops before a call that would cross the cap.

## Live run, 2026-10-02 (measured)

`node scripts/backlink-engine-run.mjs --competitors "thomasqualityconstruction.com=Thomas Quality Construction,joehaydenrealtor.com=Joe Hayden" --cap 2.5 --sample 5`
on an isolated MySQL (data under `A:\JARVIS\scratch\mysql-blscraper`). 2,229 rows (2,148 page URLs crawled, 81 domain-level seeds from Semrush top 10 and Common Crawl), then mention-only rows re-crawled
after the local-context rule below. DataForSEO: $0.5753 by response cost for the run plus $0.010 of probes = **$0.585**;
balance $49.631 -> $48.909 (the $0.72 balance drop includes other sessions spending on the same account at the same time).

| Target | Candidates | Live: independent / own network / spam | Unlinked mentions (independent) | Review | Spam | Blocked / error |
|---|---|---|---|---|---|---|
| acmeroofing.example | 249 | 0 / 18 / 1 (scamadviser.com) | 2 | 20 | 1 | 73 / 14 |
| acmeproperty.example | 278 | 1 (ibegin.com, follow) / 6 / 0 | 0 | 7 | 0 | 100 / 7 |
| acmerepair.example | 265 | 0 / 0 / 0 | 2 (one is a Bing video page) | 1 | 3 | 99 / 1 |
| acmefacilities.example | 292 | 0 / 0 / 0 | 1 | 0 | 3 | 130 / 5 |
| thomasqualityconstruction.com (competitor) | 440 | 190 ok + 26 review / - / 1 | 5 | 28 | 5 | 84 / 19 |
| joehaydenrealtor.com (competitor) | 705 | 374 ok + 31 review / - / 2 | 6 | 43 | 3 | 61 / 31 |

What the run taught the engine (all fixed on this branch):
- **Own network.** Every live link to CRR comes from Marcos's own sites (acmelistings.example, acmelistings.example,
  acmeproperty.example, acmefacilities.example, acmefacilities.example), and 18 of CRR's 20 "mentions" were the rank-and-rent sites and legacyservices.example printing
  the shared phone 555-010-0100. These are now class `ok` with rule `own-network` and counted separately, never as outreach targets.
- **Generic brand names.** "Acme Property Services" matched companies in the UK, New Zealand and Minnesota. A brand match now
  needs a Kentucky place word on the page (domain and phone matches do not).
- **Scam checkers** (scamadviser.com and similar) are SEO-stats scrapers: spam. Search engine pages are `review`, not mentions.
- Most `blocked` rows are honest: robots.txt (Yelp disallows all bots) and 403s (Facebook, LinkedIn, BBB). Nothing was bypassed.
  (Since 2026-11-14 the one written exception is Google's own `/goto?` path, above.)

Competitor intersect (referring domains linking to 2+ competitors, not to us): CRR 22, MGR 83, CPR 38, CPS 23 opportunities.
Sample check (5 per site, `site:<domain> "<competitor>"` on Google, then crawled): 2 pages confirmed with a live competitor link and
no link to us (todayshomeowner.com near-me list, local.yahoo.com listing); Zillow agent pages name the competitor without a crawlable
link; realtor.com timed out; most `site:` searches returned no page that prints the competitor's domain.
