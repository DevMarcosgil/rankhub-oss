-- resumable
-- Roofr parity lane R5b (2026-10-18): estimator page branding and the whole-account data export. Additive and replay-safe: one
-- ADD COLUMN per statement (the runner skips a column that already exists) and CREATE TABLE IF NOT EXISTS. MySQL 8 and MariaDB 11.8.
-- Estimator page options (table field_estimators from 258). Every option is OFF / empty by default, so an existing link looks
-- exactly as it did before this migration until the owner turns something on in Field > Instant Estimator.
--   brand_color          '#rrggbb' or NULL (NULL = the workspace's normal look). Checked on write and again on render.
--   show_team            1 = show the team block; team_user_ids is the JSON list of users.id the owner picked (at most 6).
--   show_booking         1 = link to the public booking page (crm_calendars, /b/<token>) the owner picked in booking_calendar_id.
--   show_reviews         1 = show up to 3 reviews already stored in crm_reviews (show_in_widget=1, rating 4 or 5). Never fetched.
--   show_showcase        1 = show the photo showcase (field_share_links kind showcase) the owner picked in showcase_link_id.
ALTER TABLE field_estimators ADD COLUMN brand_color CHAR(7) NULL;
ALTER TABLE field_estimators ADD COLUMN show_team TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN team_user_ids JSON NULL;
ALTER TABLE field_estimators ADD COLUMN show_booking TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN booking_calendar_id BIGINT NULL;
ALTER TABLE field_estimators ADD COLUMN show_reviews TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN show_showcase TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_estimators ADD COLUMN showcase_link_id BIGINT NULL;

-- Whole-account data export (workspace owner only; src/account-export.js). One row per request.
--   status         queued -> running -> ready | failed. The ZIP is built by the background job account_export (queue_id, the row in the jobs table; no column name contains "job_id", which every Field job purge scans for).
--   file_path      the ZIP under FILE_STORAGE_DIR/exports/<workspace>/. Removed when the link expires.
--   token_hash     SHA-256 of the current download token (like migration 253); the raw token is only ever in the email or on the
--                  page shown to the owner at that moment. token_hint is its last 6 characters.
--   expires_at     the link and the file stop working at this time (48 hours after the build finished).
--   summary        JSON: tables exported, rows, columns left out, files copied, limits hit. No row data, no secrets.
CREATE TABLE IF NOT EXISTS account_exports (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  requested_by INT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'queued',
  queue_id BIGINT NULL,
  token_hash CHAR(64) NULL,
  token_hint CHAR(6) NULL,
  file_path VARCHAR(512) NULL,
  file_bytes BIGINT NULL,
  file_sha256 CHAR(64) NULL,
  summary JSON NULL,
  error VARCHAR(300) NULL,
  expires_at DATETIME(3) NULL,
  finished_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_account_exports_hash (token_hash),
  INDEX idx_account_exports_ws (workspace_id, id)
);
