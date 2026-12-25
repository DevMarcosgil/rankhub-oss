# RankHub architecture

One Node 22 LTS process (Fastify) + MySQL. No build step, no bundler, no framework on the client.

## Request path

```
browser -> Fastify (src/app.js)
             |- /login /signup /logout /healthz /jobs/tick      public + ops
             |- /go?q=                                            smart route (domain -> Domain Overview, else Keyword Overview)
             |- /projects/*  /settings/*                          own data
             '- /:toolkit/:slug                                   generic tool page
                   ia.js  ->  findTool()   ->  registry.getTool('<toolkit>/<slug>')
                   handler(ctx) -> view model -> views/tool.ejs (or views/tools/<custom>.ejs)
```

`src/ia.js` is the single source of truth for navigation and routes. Adding a tool = one line in
`ia.js` + one `registerTool()` in `src/tools/<toolkit>.js`. A tool with no handler renders an honest
placeholder ("wired, no data lane yet"); it never renders an invented number.

## Tool handler contract

```js
registerTool('seo/domain-overview', async ({ req, user, workspace, plan, project, projects, input, dfs, log }) => ({
  state: 'ok' | 'empty' | 'needs' | 'error' | 'collecting',
  message, needs: { what, envVar, how },
  kpis: [{ label, value, sub }],
  charts: [{ id, type, labels, datasets, title, note }],
  tables: [{ title, columns: [{ key, label, align, kind, link }], rows, note }],
  source: { name, fetchedAt, cost, cached },
  computed: 'plain text for the "How this is computed" drawer',
  view: 'custom-view-name', extra: {},
  actions: [{ label, href, method }],
}));
```

`input` carries the header inputs (`domain, keyword, url, competitors[], location, device, date,
prompt, run`). `dfs` is a per-workspace DataForSEO client (cache + ledger + plan cap applied).
`?format=csv&table=N` exports any table; `?format=json` returns the view model (API keys work here).

## Data layer

- `src/data/dataforseo.js` — one client. `call(endpoint, task, { workspaceId, ttlDays, force })`
  hashes endpoint+params into `api_cache`, logs every call (cost, cached flag) into `usage_ledger`,
  and checks `plans.canSpend()` before any paid call. Task-level `40102 No results` is cached for a day.
- `src/data/locations.js` — verified location codes (US 2840, KY 21150, Lexington 1017818,
  Richmond 1017874, Louisville 1017825, Fayette 9057944, Madison 9057982).
- `src/plans.js` — Free / Pro / Agency / internal caps.

## Jobs

`src/jobs.js` is a queue in the `jobs` table. Handlers return `{ done: false, payload }` to run in
chunks (shared hosting caps request time). `tick()` is called by node-cron every 15 minutes and by
the external Hostinger cron (`GET /jobs/tick?key=JOBS_KEY`) as a backstop. Stuck `running` jobs are
reclaimed after 10 minutes. All scheduling uses DB time (`NOW()`), never the app clock.

Phase A jobs: `seed_keywords` (Labs `keywords_for_site`, 15 per project, cached 30 days).
Later phases add `site_audit` (crawler state machine), `rank_check` (daily SERPs), `ai_run`, `news_watch`.

## Auth and tenancy

- Passwords: Node `crypto.scrypt` (no native addon). Sessions: HMAC-signed cookie `{uid, wid, exp}`.
- Workspace = tenant. Plan lives on the workspace; the owner workspace is `internal` (unlimited).
- API keys: `Authorization: Bearer rh_...` (SHA-256 hashed at rest) act as the user who created them, revocable,
  rate-limited per key. Accepted only on `/api/*`, `/mcp` and read-only `?format=json|csv` GETs.

## API and MCP (2026-10-02)

`/api/v1` (src/api/v1.js) serves every registry tool, projects, jobs, reports, connectors, usage, playbook,
tasks and every form action as JSON; `/mcp` (src/api/mcp.js) is a stateless Streamable-HTTP MCP server whose
tools call those routes. Gates: no paid call without `run: true` (cache-only DataForSEO client), publish/send
needs `confirm: true`, plan caps unchanged. Details: docs/API.md, docs/MCP.md.
- `/embed` sets a cookie that hides the shell for a GoHighLevel custom menu link.

## Design system ("Ledger")

Warm paper background, graphite rail, one deep green accent, Instrument Sans for UI and
JetBrains Mono for figures. Dense 13px tables with sort/filter/CSV on every table. KPI tiles,
Chart.js from inline JSON. Every tool page ends with a "Source / fetched at / cost" line and a
"How this is computed" drawer. No third-party UI text, colours or layouts are reproduced.

## Files that own each phase

| Phase | Files |
|---|---|
| A (this) | `src/app.js`, `src/ia.js`, `src/auth.js`, `src/jobs.js`, `src/bootstrap.js`, `src/data/*`, `views/*`, `scripts/deploy.py` |
| B SEO data | `src/tools/seo.js`, `src/engines/difficulty.js`, `src/engines/authority.js` |
| C engines | `src/engines/crawler.js`, `src/engines/rules.js`, `src/engines/ranktrack.js`, `src/jobs/*.js`, `migrations/002_*.sql` |
| D Local/Content/Ads | `src/tools/local.js`, `src/tools/content.js`, `src/tools/ads.js`, `src/integrations/claude.js`, `migrations/003_*.sql` |
| E AI/Traffic/PR/Social/Reports/Apps/GHL | `src/tools/{ai,traffic,pr,social,reports,apps}.js`, `src/integrations/{ghl,google,meta}.js`, `src/routes/extra.js`, `migrations/004_*.sql` |
