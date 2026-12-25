# Pack C — AI SEO Wiring Doc (Migrations 670–672)

## 1. Scope & File Inventory
Built from the refreshed Dec 9, 2026 Pack C prompt (migrations `670–679` assigned; `670–672` used here, leaving `673–679` open for remaining row IDs once `ai-seo-idea-bank.json` is attached).

- `migrations/670-pack-c-aiseo-baselines-and-fanout.sql` — `pack_c_aiseo_baselines` (baseline-before-build enforcement), `pack_c_query_fanout_maps` (`AISEO-001`)
- `migrations/671-pack-c-gbp-ai-and-mentions.sql` — `pack_c_gbp_ai_audits` (`AISEO-053`), `pack_c_mention_graph` (`AISEO-037`/`AISEO-038`), `pack_c_entity_home_base` (`AISEO-042`)
- `migrations/672-pack-c-inbuild-and-categories.sql` — `pack_c_indexnow_queue` (dark queue), `pack_c_optimizer_queue_v2` (multi-engine optimizer across all 14 categories)
- `src/seo/pack-c-ai-seo-engine.js` — pure engine enforcing `ALLOWED_REAL_SOURCES` (`dataforseo`, `search_console`, `ga4`, `server_logs`, `site_content`), baseline-before-build, and dark flags
- `src/seo/mount-pack-c.js` — single Fastify route mounter (`mountPackC(app, { getScope })`)
- `public/pack-c.css` — design-token stylesheet (zero raw hex outside `:root`, 44px tap targets, 16px body)
- `views/partials/pack-c-ai-seo-hub.ejs` — ROS Grow app partial (zero inline JS)
- `test/pack-c.pure.test.js` — unit + mock-Fastify route integration + compliance tests

## 2. Exact `src/app.js` Mount Point
```js
const { mountPackC } = require('./seo/mount-pack-c');
mountPackC(app, {
  getScope: (req) => req.session && req.session.workspaceId
    ? { workspaceId: req.session.workspaceId, projectId: req.session.projectId, canMoney: Boolean(req.session.permissions?.includes('money.view')) }
    : null
});
```

## 3. CSS / View Integration
- Link `/public/pack-c.css` in the ROS layout `<head>`.
- Include `views/partials/pack-c-ai-seo-hub.ejs` inside the ROS **Grow** app (`views/ros-grow.ejs`). Fallback: render directly under `/grow/ai-seo`.

## 4. Feature Flags (All Default OFF)
- `PACK_C_INDEXNOW_PUSH=false` — queues IndexNow URLs in `queued_dark` status; zero live pushes.
- `PACK_C_GBP_AI_PUBLISH=false` — GBP AI readiness outputs `draft_only` suggestions; zero live GBP writes.
- `PACK_C_OPTIMIZER_AUTO_APPLY=false` — AI Optimizer v2 writes draft recommendations only.

## 5. Already Built (Not Duplicated)
- Existing AI referral revenue, Share-of-Model scoreboard, GSC generative-AI report, AI local pack monitoring, AI crawler access audit, Demand Desk, and `src/ai/llm.js` LLM gateway/meter are untouched.

## 6. Pending Source Register Reconciliation
- `ai-seo-idea-bank.json` (191 ideas) was not attached to the build session; migrations `673–679` remain reserved to reconcile any additional non-blocked idea IDs verbatim once uploaded.

## 7. CHANGELOG Entry
- `[Gemini] Pack C (670–672): AI SEO real-data engine with baseline-before-build enforcement, AISEO-001 fan-out mapping, AISEO-053 GBP AI audit drafts, AISEO-037/038 mention graph + citation tiering, AISEO-042 entity home base, dark IndexNow queue, and multi-engine AI Optimizer v2.`
