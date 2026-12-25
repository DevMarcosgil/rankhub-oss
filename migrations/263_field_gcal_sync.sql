-- resumable
-- Field two-way Google Calendar sync (2026-10-18). Additive and replay-safe: CREATE TABLE IF NOT EXISTS only. MySQL 8 and MariaDB 10.11.
--   field_gcal_accounts  one row per (workspace, project, user): the user's own Google consent (sealed refresh token, the
--                        calendar chosen, on/off, syncToken, last sync time, last error, paused reason). The workspace-level
--                        Google connector (Analytics, Search Console, Drive) is never touched by this consent.
--   field_gcal_map       RankHub item <-> Google event, per account. kind+ref name the RankHub item (appointment:12, milestone:5:date_start),
--                        google_event_id + etag are the Google side, rh_hash is the hash of what was last pushed, so a push is an
--                        idempotent upsert and an unchanged item costs no call.
--   field_gcal_foreign   events that exist only in Google (not created by RankHub), shown read-only as kind "Google" to that user.
--   field_gcal_log       sync log: pushes, pulls, conflicts (last-modified wins), pauses, errors.
CREATE TABLE IF NOT EXISTS field_gcal_accounts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  google_email VARCHAR(190) NOT NULL DEFAULT '',
  tokens JSON NULL,
  calendar_id VARCHAR(255) NOT NULL DEFAULT '',
  calendar_name VARCHAR(255) NOT NULL DEFAULT '',
  calendars JSON NULL,
  sync_enabled TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(12) NOT NULL DEFAULT 'active',
  pause_reason VARCHAR(500) NOT NULL DEFAULT '',
  sync_token TEXT NULL,
  queued_at DATETIME(3) NULL,
  last_sync_at DATETIME(3) NULL,
  last_ok_at DATETIME(3) NULL,
  last_error VARCHAR(1000) NOT NULL DEFAULT '',
  last_counts JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_gcal_account (workspace_id, project_id, user_id),
  INDEX idx_gcal_account_due (sync_enabled, status, queued_at)
);
CREATE TABLE IF NOT EXISTS field_gcal_map (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  account_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  ref VARCHAR(80) NOT NULL,
  google_event_id VARCHAR(255) NOT NULL,
  etag VARCHAR(120) NOT NULL DEFAULT '',
  google_updated DATETIME(3) NULL,
  rh_hash CHAR(40) NOT NULL DEFAULT '',
  rh_start_ms BIGINT NOT NULL DEFAULT 0,
  last_pushed_at DATETIME(3) NULL,
  state VARCHAR(10) NOT NULL DEFAULT 'linked',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_gcal_map_item (account_id, kind, ref),
  INDEX idx_gcal_map_event (account_id, google_event_id)
);
CREATE TABLE IF NOT EXISTS field_gcal_foreign (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  account_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  google_event_id VARCHAR(255) NOT NULL,
  title VARCHAR(300) NOT NULL DEFAULT '',
  start_at VARCHAR(40) NOT NULL,
  end_at VARCHAR(40) NULL,
  all_day TINYINT(1) NOT NULL DEFAULT 0,
  start_ms BIGINT NOT NULL DEFAULT 0,
  html_link VARCHAR(500) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_gcal_foreign (account_id, google_event_id),
  INDEX idx_gcal_foreign_range (workspace_id, project_id, user_id, start_ms)
);
CREATE TABLE IF NOT EXISTS field_gcal_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  account_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  level VARCHAR(8) NOT NULL DEFAULT 'info',
  event VARCHAR(24) NOT NULL,
  ref VARCHAR(80) NOT NULL DEFAULT '',
  message VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_gcal_log_account (account_id, id)
);
