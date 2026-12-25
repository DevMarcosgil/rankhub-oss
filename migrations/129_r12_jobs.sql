-- resumable
-- 129_r12_jobs.sql (round 12, track 2: jobs, 2026-10-06). Additive only; MySQL 8 and MariaDB 10.11 (no JSON casts, no
-- generated columns). One ADD COLUMN / ADD INDEX per statement and CREATE TABLE IF NOT EXISTS, so a replay after a crash
-- is safe (the runner skips an existing column or index; MODIFY to the same ENUM is a no-op).
-- crm_tasks.photo_id (BQ-24): a task pinned to one photo of its job ("Add task" on the photo page). NULL = not pinned.
-- Checklist item kinds (BQ-25): dropdown (one of a list), date (YYYY-MM-DD) and paragraph (long text) join check / text /
--   number / photo, on template rows and on the copies on a job. options = the dropdown's choices, a JSON array of
--   strings kept as TEXT (parsed in src/field/checklists-extra.js; NULL for every other kind).
-- field_portal_links (BQ-22): one customer portal link per job (/share/portal/<32 hex>). A new link revokes the old one;
--   revoked_at set = 404. The portal shows status, sent/signed proposals, customer-access documents, photos already in a
--   live share link of the job and issued invoices. Never notes, costs, A/P, commissions, the Job Log or unshared photos.
-- field_idempotency (BQ-21) already has every column the offline replay needs (workspace_id, idem_key, action, job_id,
--   result_id); nothing is added to it.
ALTER TABLE crm_tasks ADD COLUMN photo_id BIGINT NULL;
ALTER TABLE crm_tasks ADD INDEX idx_crm_tasks_photo (photo_id);
ALTER TABLE field_checklist_template_items MODIFY COLUMN kind ENUM('check','text','number','photo','dropdown','date','paragraph') NOT NULL DEFAULT 'check';
ALTER TABLE field_checklist_template_items ADD COLUMN options TEXT NULL;
ALTER TABLE field_checklist_items MODIFY COLUMN kind ENUM('check','text','number','photo','dropdown','date','paragraph') NOT NULL DEFAULT 'check';
ALTER TABLE field_checklist_items ADD COLUMN options TEXT NULL;
CREATE TABLE IF NOT EXISTS field_portal_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  token CHAR(32) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  views INT NOT NULL DEFAULT 0,
  last_viewed_at DATETIME(3) NULL,
  UNIQUE KEY uq_field_portal_token (token),
  INDEX idx_field_portal_job (workspace_id, project_id, job_id, revoked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
