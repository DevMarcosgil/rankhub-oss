# Pack A — Parity Register Completion Wiring Doc (Migrations 650–653)

## 1. Scope & File Inventory
Built from Section 2 of the refreshed Dec 9, 2026 Pack A prompt (assigned range `650–659`; `650–653` used here, leaving `654–659` open for verbatim row-ID reconciliation once `missing-features-register.json` is attached).

- `migrations/650-pack-a-bluebeam-takeoff-markups.sql` — takeoff documents, multi-viewport scales, markups, and undo history (builds around existing `FIELD_PLAN_FILL` magic fill)
- `migrations/651-pack-a-jobber-booking-client-hub.sql` — online booking config/requests, token-gated client hub, draft-only quote follow-up sequences
- `migrations/652-pack-a-crm-jn-cotality-parity.sql` — GoHighLevel/JobNimbus config surfaces, integer-cents financial summaries, Cotality S8–S12 / Parts 2–6 scopes
- `migrations/653-pack-a-seo-cam-roofr-parity.sql` — DataForSEO honest-limit SEO reports, dark social post drafts, GBP 2-way sync conflict records, Roofr work-order/photo/setting drafts
- `src/parity/pack-a-bluebeam-engine.js` — pure geometry, two-point & typed scale calibration, multi-viewport resolution, slope math, area cutouts, centroid, subject summaries, CSV/XML export, Bluebeam XML import parser, undo stack, print-batch planner
- `src/parity/pack-a-lanes-engine.js` — Jobber, GoHighLevel, JobNimbus, Cotality, Semrush/DataForSEO, CompanyCam, and Roofr pure helpers
- `src/parity/mount-pack-a.js` — single Fastify route mounter (`mountPackA(app, { getScope })`)
- `public/pack-a.css` — design-token stylesheet (zero raw hex outside `:root`, 44px tap targets, 16px body)
- `public/pack-a.js` — event delegation script (zero inline JS in `.ejs` views)
- `views/partials/pack-a-bluebeam-takeoff.ejs` — host view: ROS Jobs / Capture takeoff view (`views/ros-jobs.ejs` / `views/sketch.ejs`)
- `views/partials/pack-a-jobber-hub.ejs` — host view: ROS Customers / Schedule (`views/ros-customers.ejs`)
- `views/partials/pack-a-parity-console.ejs` — host view: ROS All Tools / Grow (`views/ros-tools.ejs`)
- `test/pack-a.pure.test.js` — pure unit tests, mock-Fastify route integration (`401`, `403`, `404`), and compliance checks

## 2. Exact `src/app.js` Mount Point
```js
const { mountPackA } = require('./parity/mount-pack-a');
mountPackA(app, {
  getScope: (req) => req.session && req.session.workspaceId
    ? { workspaceId: req.session.workspaceId, projectId: req.session.projectId, canMoney: Boolean(req.session.permissions?.includes('money.view')) }
    : null
});
```

## 3. CSS, JS & View Integration
- Link `/public/pack-a.css` and `<script src="/public/pack-a.js" defer></script>` in the ROS layout.
- Include `views/partials/pack-a-bluebeam-takeoff.ejs` in Jobs/Capture, `views/partials/pack-a-jobber-hub.ejs` in Customers/Schedule, and `views/partials/pack-a-parity-console.ejs` in All Tools/Grow.

## 4. Feature Flags (All Default OFF)
- `PACK_A_GHL_SENDING=false`
- `PACK_A_QUOTE_FOLLOWUP_SEND=false`
- `PACK_A_SOCIAL_PUBLISH=false`
- `PACK_A_GBP_TWO_WAY_SYNC=false`
- `PACK_A_ROOFR_WO_EMAIL_SEND=false`
- `PACK_A_CLIENT_HUB_PUBLIC=false`
- `PACK_A_BOOKING_PUBLIC=false`

## 5. SKIPPED-BLOCKED Items (Verbatim from Prompt)
- **CompanyCam:** `LiDAR/360/Dual Video are waiting on TestFlight — skip.`
- **Roofr:** `All supplier-integration rows (ABC/QXO/SRS, live pricing, Gmail/Calendar OAuth, catalog import) are SKIPPED-BLOCKED.`
- **Cotality:** `True Xactimate export is partner-gated — SKIPPED-BLOCKED.`

## 6. Pending Source Register Reconciliation
- `missing-features-register.json` (407 rows) was not attached to the build session; migrations `654–659` remain reserved for verbatim row-ID reconciliation once uploaded.

## 7. CHANGELOG Entry
- `[Gemini] Pack A (650–653): Bluebeam takeoff/markup editor around magic fill, Jobber booking/client hub/draft follow-ups, GHL/JN/Cotality S8–S12 parity, DataForSEO honest-limit SEO reports, and dark CompanyCam/Roofr surfaces.`
