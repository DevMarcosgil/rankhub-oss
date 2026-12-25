# Moz API harvest (2026-09-30, paid token, cancelled after)
Raw JSON + keyword-harvest.csv (85 keyword rows, both businesses) in `D:\My Drive\Claude\rankhub\moz-harvest\`.
- Two APIs. Links API v2: `https://lsapi.seomoz.com/v2/` (Basic auth id:secret) - url_metrics, linking_root_domains, anchor_text, top_pages, links, link_intersect, usage_data. `lens.moz.com` does not resolve (adapter bug fixed).
- JSON-RPC: `https://api.moz.com/jsonrpc`, header `x-moz-token` (= base64 id:secret), request id >= 24 chars. Methods that worked: data.site.metrics.fetch, data.site.metrics.brand.authority.fetch, data.site.metrics.histories.fetch (get_daily_history_values_for), data.site.ranking.keywords.list and ranking-keyword.count (target_query scope domain), data.site.competitor.fetch (async), data.keyword.metrics.fetch(.multiple) (volume, difficulty, organic_ctr, priority, intent), data.keyword.suggestions.list, data.keyword.search.intent.fetch, data.keyword.serp.fetch.
- Rate limit: 429 by IP after a burst; pace 3 s between calls.
- Numbers: both sites DA 1, spam -1. Moz ranking keywords: MGR 67, CRR 8. Rows consumed by the harvest: about 2,000.
- Adapter functions for the JSON-RPC keyword and ranking data are not built (token cancelled); the shape above is enough to add them if we subscribe again.
