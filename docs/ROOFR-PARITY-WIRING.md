# Roofr Parity Closeout — Audit, Bug Fixes & Wiring Guide for Codex/GPT

This branch (`feat/roofr-parity-closeout-v2`) provides the clean, standalone modules, phone-first UI partials, CSS, and pure unit tests that resolve the **3 blocking bugs** found across Roofr draft PRs `#654` and `#542`, and prepares the UI for `#541` (Rep Signature) and `#551` (Job Inbox Activity).

## Files Added
- `src/field/roofr-work-order-lifecycle.js` — Canonical 8-status work-order constants & allowlists (`viewed` included in crew response, reschedule, cancel, and Concierge open-work-order filter; transitions legacy `dispatched` + `viewed_at` rows).
- `src/field/roofr-estimator-compat.js` — Dual-hash replay matcher (fixes `409` when replaying against pre-change receipts), legacy JSON view formatter (fixes 3 broken legacy JSON tests), and pure financing calculator.
- `src/field/roofr-exterior-gla.js` — Explicit opt-in exterior wall thickness helper (eliminates PR #542's unsourced 6-inch default in headline square footage).
- `public/roofr-parity.css` — 390px phone-first CSS (`>=44px` tap targets, zero sideways scroll).
- `views/partials/roofr-rep-signature.ejs` — Company representative signature settings + customer script preview (with `value="0"` hidden checkbox fix).
- `views/partials/roofr-job-inbox-activity.ejs` — Job Notes & Activity tab email/SMS filter bar & conversation list.
- `views/partials/roofr-estimator-financing.ejs` — Financing display fieldset + explicit GLA wall-thickness summary panel.
- `test/roofr.parity-closeout.pure.test.js` — Unit tests covering all 3 bug fixes.

## Surgical Wiring & Rebase Checklist (Existing Roofr PRs)
1. **Fix & land PR #654 (17 Roofr click-check fails):**
   - In `src/field/work-orders.js`, `src/routes/field-work-order-share.js`, `src/concierge/sync.js`, and plan visit rescheduling/cancellation, import the allowlists and `shouldTransitionToViewed` from `src/field/roofr-work-order-lifecycle.js`. Update `markViewed` SQL so `status='dispatched'` transitions to `'viewed'` even when `viewed_at IS NOT NULL` (`viewed_at = COALESCE(viewed_at, CURRENT_TIMESTAMP(3))`).
   - In `src/field/estimator.js` and `src/routes/estimator.js`, replace the raw `prior.payload_hash !== hash` check with `!matchesPriorEstimateHash(prior.payload_hash, ...)` and use `formatEstimatorView(r, money, { includeRequestKeyWhenUnpriced: !wantsJson(req) })` so all 22/22 estimator tests pass (including the 3 legacy JSON tests and locked-price embed copy).
2. **Fix & land PR #542 (Exterior Square Footage):**
   - In `src/field/gla-math.js` and `src/field/estimate-gla.js`, replace the default `6` inch wall thickness with `buildGlaHeadline(insideSqFt, { exteriorWallIn, computeExteriorSqFt })` from `src/field/roofr-exterior-gla.js` so headline square footage stays "Inside the walls" unless the estimator explicitly enters a wall thickness.
3. **Rebase & land PR #541 (Rep Signature) & PR #551 (Job Inbox Activity):**
   - The #541 signature port uses `587_proposal_rep_signature.sql`. Migration 585 belongs to the 2026 Roofr features, and 586 is reserved by JobNimbus PR #743. Keep the tenant-scoped `WHERE id=? AND workspace_id=? AND project_id=?` fix on `field_proposals.rep_signature`.
   - Include `views/partials/roofr-rep-signature.ejs`, `views/partials/roofr-job-inbox-activity.ejs`, and `public/roofr-parity.css`.
4. **Rebase PR #642 (Claim Packets) & PR #623 (247 Click-Check Pack):**
   - Rebase #642 onto `main` after #736 merges (resolving `docs/MAP.md`), then use #623's `scripts/roofr-click-check.mjs` to walk the remaining live rows.

## Verification Commands
```bash
node --test test/roofr.parity-closeout.pure.test.js
node --test test/roofr-fails.pure.test.js test/field.work-order-crew.pure.test.js test/field.job-work-orders.test.js
npm run gates
node scripts/map.mjs --check
npm run typecheck
```
