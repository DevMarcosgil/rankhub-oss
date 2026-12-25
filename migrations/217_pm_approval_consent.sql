-- 217_pm_approval_consent.sql (realty field RF3 review, 2026-10-10): an owner's approval survives a raised price.
-- pm_owner_approvals (migrations/216_pm_approvals.sql) keeps one row per owner per work order, so asking again at a
-- higher price reuses the approved row. These columns keep the last approval on that row while it waits again, so a
-- price lowered back to what the owner approved is approved again without asking (src/pm/approvals.js syncApproval).
-- resumable
-- pm_owner_approvals.approved_cents   the amount this owner last approved, BIGINT cents, NULL = never approved
-- pm_owner_approvals.approved_at      when they approved it, NULL = never
-- pm_owner_approvals.approved_note    their note with it, '' = none
-- pm_owner_approvals.approved_via     portal | staff, NULL = never
-- One ADD per statement: the runner skips a column already there, so a replay is safe. No CHARACTER SET or COLLATE
ALTER TABLE pm_owner_approvals ADD COLUMN approved_cents BIGINT NULL;
ALTER TABLE pm_owner_approvals ADD COLUMN approved_at DATETIME(3) NULL;
ALTER TABLE pm_owner_approvals ADD COLUMN approved_note VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE pm_owner_approvals ADD COLUMN approved_via VARCHAR(10) NULL;
