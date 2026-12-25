-- resumable
-- Photo Inbox + Google Photos import (2026-10-23, Marcos: "upload a massive amount of photos into a folder, then pick
-- photos in that folder and file batches to a job; move a photo to another job; add photos from Google Photos").
-- Additive and replay-safe: CREATE TABLE IF NOT EXISTS, one ADD COLUMN / ADD INDEX per statement, no CHARACTER SET /
-- COLLATE (test/schema.collation.test.js).
--   field_photo_folders     an upload batch or a Google Photos import ("folder"). Photos keep folder_id after they are
--                           filed to a job, so a folder shows what is still unfiled and what went where.
--   field_photos.folder_id  the folder a photo arrived in (NULL = the Camera or a job page upload).
--   field_gphotos_accounts  one per (workspace, user): that user's own Google consent for the Photos Picker API
--                           (scope photospicker.mediaitems.readonly only), tokens sealed like field_gcal_accounts.
--   field_gphotos_sessions  one Picker session: the user picks in Google Photos, then the import job copies the picked
--                           items into a folder (or straight onto a job).
--   field_gphotos_items     the picked items of a session and each one's outcome (photo_id, or the error).
CREATE TABLE IF NOT EXISTS field_photo_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'upload',
  created_by INT NULL,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_photo_folders_scope (workspace_id, project_id, archived_at, id)
);

ALTER TABLE field_photos ADD COLUMN folder_id BIGINT NULL;
ALTER TABLE field_photos ADD INDEX idx_field_photos_folder (project_id, folder_id, job_id);

CREATE TABLE IF NOT EXISTS field_gphotos_accounts (
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  tokens TEXT NOT NULL,
  scope VARCHAR(500) NOT NULL DEFAULT '',
  connected_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS field_gphotos_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  google_session_id VARCHAR(128) NOT NULL,
  picker_uri VARCHAR(512) NOT NULL DEFAULT '',
  folder_id BIGINT NULL,
  job_id BIGINT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'picking',
  items_total INT NOT NULL DEFAULT 0,
  items_done INT NOT NULL DEFAULT 0,
  items_failed INT NOT NULL DEFAULT 0,
  error VARCHAR(500) NULL,
  expires_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_gphotos_sessions_google (google_session_id),
  INDEX idx_field_gphotos_sessions_user (workspace_id, project_id, user_id, id)
);

CREATE TABLE IF NOT EXISTS field_gphotos_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  session_id BIGINT NOT NULL,
  media_id VARCHAR(255) NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'photo',
  mime VARCHAR(100) NULL,
  filename VARCHAR(255) NULL,
  create_time DATETIME NULL,
  width INT NULL,
  height INT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'queued',
  photo_id BIGINT NULL,
  error VARCHAR(255) NULL,
  UNIQUE KEY uq_field_gphotos_items (session_id, media_id),
  INDEX idx_field_gphotos_items_status (session_id, status, id)
);
