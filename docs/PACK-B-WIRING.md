# Pack B — Future Register ("Missing — code not built") Wiring Doc (Migrations 660–662)

## 1. Scope & File Inventory
Built from Section 3 of the refreshed Dec 9, 2026 Pack B prompt (assigned range `660–669`; `660–662` used here, leaving `663–669` open for verbatim `future-needs-register.json` row-ID reconciliation once uploaded). **Zero `"Can't make"` rows are built** — the engine strictly blocks and parks them.

- `migrations/660-pack-b-lane-registry-and-parked-guard.sql` — register item table (`missing_buildable` vs `parked_cant_make`) + per-lane module config table
- `migrations/661-pack-b-firecrawl-and-field-extensions.sql` — Firecrawl dark crawl/extract queue, JobNimbus missing-tier workflow boards, Bluebeam missing-tier slip-sheet sets
- `migrations/662-pack-b-cam-seo-roofr-jobber-extensions.sql` — CompanyCam photo checklists & before/after pairs, Semrush/DataForSEO keyword gap audits, Roofr/Jobber/Cotality/Estimating/Proposals/ROS-Grow extensions
- `src/future/pack-b-engine.js` — pure parked-row guard, verbatim `future-needs-register.json` importer, and lane builders
- `src/future/mount-pack-b.js` — single Fastify route mounter (`mountPackB(app, { getScope })`)
- `public/pack-b.css` — design-token stylesheet (zero raw hex outside `:root`, 44px tap targets, 16px body)
- `views/partials/pack-b-future-lanes.ejs` — ROS All Tools / Jobs / Grow partial (zero inline JS)
- `test/pack-b.pure.test.js` — pure unit tests, mock-Fastify route integration (`401`, `403`, `400 parked`, `404`), and compliance checks

## 2. Exact `src/app.js` Mount Point
```js
const { mountPackB } = require('./future/mount-pack-b');
mountPackB(app, {
  getScope: (req) => req.session && req.session.workspaceId
    ? { workspaceId: req.session.workspaceId, projectId: req.session.projectId, canMoney: Boolean(req.session.permissions?.includes('money.view')) }
    : null
});
```

## 3. CSS & View Integration
- Link `/public/pack-b.css` in the ROS layout `<head>`.
- Include `views/partials/pack-b-future-lanes.ejs` inside ROS **All Tools** (`views/ros-tools.ejs`). Fallback: render under `/tools/future-lanes`.

## 4. Feature Flags (All Default OFF)
- `PACK_B_FIRECRAWL_LIVE=false`
- `PACK_B_JN_AUTOMATION_LIVE=false`
- `PACK_B_CC_TIMELINE_SHARE=false`
- `PACK_B_JOBBER_RESCHEDULE_SEND=false`
- `PACK_B_SEMRUSH_SCHEDULED_POLL=false`

## 5. PARKED ("Can't make") Enforcement
- Every row whose status begins with `"Can't make"` (~171 rows in `future-needs-register.json`) is classified `parked_cant_make` on import and rejected with HTTP `400 cannot_build_parked_row` if activation is attempted.

## 6. Pending Source Register Reconciliation
- `future-needs-register.json` (512 rows) was not attached to the build session; migrations `663–669` remain reserved for lane-by-lane verbatim row-ID reconciliation once uploaded.

## 7. CHANGELOG Entry
- `[Gemini] Pack B (660–662): Future register lane architecture with strict "Can't make" parked-row guard, dark Firecrawl queue, Bluebeam slip-sheeting, CompanyCam checklists/before-after pairs, DataForSEO keyword gap, and Roofr/Jobber/single-row extensions.`
