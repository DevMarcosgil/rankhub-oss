# RankHub Next-Wave 5-Pack — Wiring & Verification Guide

Migrations `642`–`645` (sit cleanly after PR #772's `639`–`641`). Bare `ENGINE=InnoDB;` only, Ship Dark by default, zero invented prices.

1. **Track 1 — Exit / PE Diligence Room (`migrations/642_books_diligence_room.sql`, `src/books/diligence-room.js`, `views/partials/books-diligence-room.ejs`):**
   - Mount on `/books/diligence` using existing Books P&L, AR/AP, vendor COI/W-9, and recurring contract queries.
2. **Track 2 — Visual Pricebook & Good/Better/Best (`migrations/643_field_pricebook_gbb.sql`, `src/field/pricebook-gbb.js`, `views/partials/field-pricebook-gbb.ejs`):**
   - Mount on Field Catalog & Proposal Builder; never pre-fill prices (`null` displays "Price pending walkthrough").
3. **Track 3 — PM Owner Statements, Trust Ledger & Ship-Dark Screening (`migrations/644_pm_owner_statements_and_screening.sql`, `src/pm/owner-statements.js`, `src/pm/tenant-screening-adapter.js`, `views/partials/pm-owner-statement-and-screening.ejs`):**
   - Mount Owner Statements inside Books/PM and Screening Request on Contact detail (`SCREENING_LIVE_ENABLED = false`).
4. **Track 4 — Reusable Facility / Church / HOA Starter Pack (`migrations/645_clay_facility_pack_templates.sql`, `src/clay/facility-starter-pack.js`, `views/partials/clay-facility-starter-pack.ejs`):**
   - Mount inside the Clay Library starter packs menu.
5. **Track 5 — iOS Build 5+ Sync (`src/ios/build5-manifest.js`):**
   - Serve `buildIosRuntimeBootstrap(...)` from `/api/ios/bootstrap` so Build 5 (`pro.centraltree.rankhub`) picks up ROS App Shelf, 55yo UX CSS, JN-140 upload compression, and `verticalagent.app` cutover flag.

## Verification
```bash
node --test test/next-wave-5pack.pure.test.js
npm run map
npm run gates
npm run typecheck
```
