# AI-SEO Workbench (Parity #4) — Wiring Guide

Migration `641` (renumbered from draft PR #746, sits after `639` and `640`) closes the gaps found across the AI-SEO Workbench and late-2026 GEO leaders (Semrush AI Visibility, Ahrefs Brand Radar, Profound, Otterly, Peec AI).

## Wiring Steps (Migration 641)
1. **Playbook Repair (`data/playbook.json`):** Run `repairPlaybookCatalog` from `src/seo/aiseo-playbook-repair.js` against `data/playbook.json` so all 9 missing tools (`seo/optimizer`, `seo/ai-optimizer`, `seo/uiux-checker`, `seo/site-redesign`, `seo/directory-tracker`, `traffic/ai-referrals`, `local/gbp-optimizer`, `crm/leads`, `field/ai-receptionist`) are present and every entry has a `cost_note`. Verify `node scripts/check-playbook.mjs` and `python3 scripts/build-playbook.py` both exit 0.
2. **Real Query Fan-Out Persistence (`src/jobs/ai_run.js` + Demand Desk):** When `ai_run.js` extracts provider `fan_out_queries`, call `storeRunFanoutQueries(scope, ...)` from `src/seo/aiseo-query-fanout.js`. Surface `buildFanoutCoverageReport` on `/seo/demand-desk` with `views/partials/aiseo-nextgen-panels.ejs` (`ai4Widget: 'fanout'`).
3. **Agentic Readiness (`src/tools/seo-citable.js` or Site Audit):** Fetch `/robots.txt` and `/llms.txt` on Run (using existing SSRF-safe fetcher), evaluate with `auditRobotsForAiBots` and `auditLlmsTxt`, generate a stored-facts `/llms.txt` via `generateLlmsTxtDraft`, and render `ai4Widget: 'agentic'`.
4. **AI-SEO Deploy Drift Monitor:** On Run, snapshot fetched pages via `extractCitabilitySnapshot` and compare against `getBaselineDriftSnapshot` using `diffCitabilitySnapshots`. Add a "Set as baseline" button calling `saveDriftSnapshot(..., { isBaseline: true })` and render `ai4Widget: 'drift'`.
5. **AI Crawler vs. Citation Funnel (`views/tools/seo-bot-log.ejs` + Planner Desk):** Feed stored `log_hits` + `ai_runs` cited URLs into `buildAiBotFunnel` (`src/seo/aiseo-bot-rollup.js`) and render `ai4Widget: 'bots'`. Link `public/aiseo-nextgen.css` in `views/layout.ejs` / `views/layout-app.ejs` when `app === 'seo'`.

## Verification Commands
```bash
node --test test/aiseo.nextgen-closeout.pure.test.js
node scripts/check-playbook.mjs
python3 scripts/build-playbook.py
npm run gates
node scripts/map.mjs --check
npm run typecheck
```
