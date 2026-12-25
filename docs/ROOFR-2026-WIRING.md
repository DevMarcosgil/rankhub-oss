# Roofr Late-2026 Features — Wiring Guide for Codex/GPT

Branch: `feat/roofr-2026-features-closeout` (Migration `585`, sits after Jobber `584`).

## Modules Added
- `migrations/585_roofr_2026_features.sql`
- `src/field/roofr-bulk-and-ids.js` — Structured Job IDs (`mintJobCode`) + bulk job & calendar actions (`runBulkJobAction`, `runBulkCalendarAction`)
- `src/field/roofr-blocking-tasks.js` — Stage-blocking tasks (`addBlockingTask`, `completeBlockingTask`, `waiveBlockingTask`, `checkJobStageBlockers`)
- `src/field/roofr-recurring-events.js` — Repeating Field calendar events (`expandRecurringEvent`, `saveRecurrenceRule`)
- `src/field/roofr-proposal-rounding.js` — Per-line proposal material quantity rounding (`adjustProposalLineQuantity`, `computeProposalLineTotalCents`)
- `src/field/roofr-invoice-fee.js` — Automatic invoice platform fee pass-through (`calculatePlatformFeeLine`, `getInvoiceFeePolicy`, `saveInvoiceFeePolicy`)
- `views/partials/roofr-2026-controls.ejs`
- `test/roofr.2026-features.pure.test.js`

## Wiring Steps
1. Call `mintJobCode(scope, job.id)` on job creation in `src/field/store.js` and display `job_code` on `views/tools/field-board.ejs` and `views/tools/field-job.ejs`.
2. Call `checkJobStageBlockers(scope, jobId, targetStage)` inside stage-move handlers (`src/field/boards.js` and `POST /field/board/bulk`) so open blocking tasks return `409` with the blocker list.
3. Wire `POST /field/board/bulk` and `POST /field/calendar/bulk` to `runBulkJobAction` / `runBulkCalendarAction`, and include `roofr-2026-controls.ejs` (`bulk-jobs`, `blocking-tasks`, `recurrence`, `invoice-fee`).
4. Expand recurring events in `src/field/calendar-events.js` via `expandRecurringEvent`.
5. Wire `computeProposalLineTotalCents` into proposal line edits (`src/field/proposals.js`) and `calculatePlatformFeeLine` into invoice total calculation (`src/crm/invoice-lines.js`).
