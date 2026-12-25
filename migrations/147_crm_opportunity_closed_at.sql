-- 147_crm_opportunity_closed_at.sql (repair-09, 2026-10-07): when a deal was closed (won / lost / abandoned), so the
-- CRM dashboard's won revenue counts the closing period, not the day the deal was created (src/crm/reporting.js).
-- resumable
-- crm_opportunities.closed_at         set by setDealStatus / bulkDeals when the status leaves 'open'; NULL again on reopen.
-- crm_opportunities.closed_at_source  'event' when stamped at the status change; 'backfill' for deals already closed
--                                     before this migration (stamped from stage_changed_at / updated_at / created_at,
--                                     the best dates on file, so the report can say how many closing dates are assumed).
-- One ADD COLUMN per statement: the runner skips one already applied, so a replay is safe. The UPDATE is idempotent.
ALTER TABLE crm_opportunities ADD COLUMN closed_at DATETIME(3) NULL;
ALTER TABLE crm_opportunities ADD COLUMN closed_at_source VARCHAR(16) NULL;
UPDATE crm_opportunities SET closed_at = COALESCE(stage_changed_at, updated_at, created_at), closed_at_source = 'backfill' WHERE status IN ('won','lost','abandoned') AND closed_at IS NULL;
