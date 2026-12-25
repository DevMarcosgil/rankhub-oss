-- resumable
-- 124_r11_crm.sql (r11 CRM track, BUG-028, 2026-10-05). Deals gain updated_at and last_activity_at so the weekly
-- "stale > 14 days" review can tell idle deals from active ones. src/crm/store.js touchDeal() sets both on a stage
-- move, an edit, a note, a task or a message on the deal's contact; existing rows are backfilled from created_at.
-- One ADD COLUMN / ADD INDEX per statement (the runner skips one already applied) and UPDATEs guarded by their WHERE,
-- so a replay after a crash is safe. Works on MySQL 8 and MariaDB 10.11.
ALTER TABLE crm_opportunities ADD COLUMN updated_at DATETIME(3) NULL;
ALTER TABLE crm_opportunities ADD COLUMN last_activity_at DATETIME(3) NULL;
UPDATE crm_opportunities SET updated_at = created_at WHERE updated_at IS NULL;
UPDATE crm_opportunities SET last_activity_at = created_at WHERE last_activity_at IS NULL;
ALTER TABLE crm_opportunities ADD INDEX idx_crm_opps_activity (workspace_id, project_id, last_activity_at);
