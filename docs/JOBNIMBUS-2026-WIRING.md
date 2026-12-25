# JobNimbus 2026 Parity Closeout — Wiring Guide

Migration `640` (renumbered from draft PR #745, sits after `639_jobnimbus_parity_closeout.sql`).

## Modules Added
- `migrations/640_jobnimbus_2026_parity.sql`
- `src/field/jn-price-override.js` — **JN-072**: Override total price with exact integer-cent proportional line rebalancing & locked-line support
- `src/field/jn-upload-quality.js` — **JN-140**: Photo upload quality / compression presets (`original`, `high`, `balanced`, `compact`)
- `src/field/jn-loan-tracker.js` — **Fall 2026 Financing Tracker**: Track loan applications, approvals, and up-to-50% progress payment draws on the job record
- `src/field/jn-analytics-rollup.js` — **Fall 2026 Analytics & Enterprise Roll-Up**: Sales close rate, workflow stalled jobs, A/R outstanding, and Profit Tracker gross margin across branches
- `public/jn-parity.css` — 390px phone-first CSS (`>=44px` tap targets)
- `views/partials/jn-2026-panels.ejs`
- `test/jobnimbus.2026-parity.pure.test.js`

## Wiring Steps
1. Link `public/jn-parity.css` in `views/layout.ejs` / `views/layout-app.ejs` for `field`.
2. Wire `rebalanceLinesToTarget` + `logPriceOverride` into `POST /field/proposals/:id/override-total` and include `jn-2026-panels.ejs` (`price-override`) on `views/tools/field-proposal.ejs`.
3. Wire `getUploadQualityPref` / `saveUploadQualityPref` into `views/tools/field-settings.ejs` and pass the preset to `public/camera.js` / `public/photo-inbox.js`.
4. Wire `saveJobLoan` / `listJobLoans` into `views/tools/field-job.ejs` (`loan-tracker`) and `buildBranchAnalyticsRollup` into `views/tools/field-dashboard.ejs` (`branch-rollup`).
