# JobNimbus Parity Closeout — Wiring & Verification Guide

This consolidated parity closeout (Migration `639`, renumbered from draft PR #743) closes the remaining code-buildable software gaps from the 298-row JobNimbus parity recount and the Fall 2026 JobNimbus Rollout.

## Files Added
- `migrations/639_jobnimbus_parity_closeout.sql` (`field_estimate_price_overrides`, `field_image_quality_prefs`, `field_measure_order_insurance`)
- `src/field/jn-override-total.js` (**JN-072** #1 missing software gap — override total price & proportionally rebalance lines)
- `src/field/jn-image-quality.js` (**JN-140** — Field photo upload-compression / quality setting)
- `src/field/jn-scout-voice.js` (**JN-170** Scout-style voice command preview parser + **Fall 2026 Analytics AI** read-only dashboard router)
- `src/field/jn-enterprise-rollup.js` (**JN-271** + **Fall 2026 Enterprise** multi-location roll-up summary)
- `src/field/jn-measure-insurance.js` (**JN-287** — capture insurance info directly on measurement orders/imports)
- `public/jn-parity.css` (390px phone-first CSS, >=44px tap targets)
- `views/partials/jn-estimate-override-total.ejs`
- `views/partials/jn-field-settings-quality.ejs`
- `views/partials/jn-scout-voice-bar.ejs`
- `views/partials/jn-enterprise-rollup.ejs`
- `test/jobnimbus.parity-closeout.pure.test.js`

## Surgical Wiring Steps Remaining (Existing Files)
1. **JN-072 (`src/field/proposals.js`, `views/tools/field-proposal.ejs`)**:
   - Add `POST /field/proposal/override-total` calling `rebalanceLinesToTargetTotal(lines, targetCents)`, saving updated line totals in one transaction, logging to `field_estimate_price_overrides`, and including `views/partials/jn-estimate-override-total.ejs`.
2. **JN-140 (`src/tools/field-jn109.js`, `views/tools/field-settings.ejs`, `public/camera-core.js`)**:
   - Add `POST /field/settings/image-quality` calling `saveImageQualityPrefs(scope, req.body)`, include `views/partials/jn-field-settings-quality.ejs`, and pass `max_dimension_px` / `jpeg_quality` to `public/camera-core.js`.
3. **JN-170 & Analytics AI (`src/tools/field.js`, `views/tools/field-home.ejs`)**:
   - Wire `POST /field/scout/parse` (`parseFieldVoiceCommand` / `routeAnalyticsQuestion`) and `POST /field/scout/confirm` (requiring explicit user confirmation + existing job role checks) with `views/partials/jn-scout-voice-bar.ejs`.
4. **JN-271 Enterprise Roll-Up (`src/tools/field-report-builder.js`, `views/tools/field-reports.ejs`)**:
   - Query location-grouped totals across accessible `workspace_locations`, pass through `buildEnterpriseRollup(rows, { canViewMoney })`, and include `views/partials/jn-enterprise-rollup.ejs`.
5. **JN-287 Measure Insurance (`src/field/measure-import.js`, `views/tools/field-measure.ejs`)**:
   - Call `saveMeasureOrderInsurance` on measurement import/order submit and mirror non-empty fields into `field_job_insurance`.

## Verification Commands
```bash
node --test test/jobnimbus.parity-closeout.pure.test.js
npm run gates
node scripts/map.mjs --check
npm run typecheck
```
