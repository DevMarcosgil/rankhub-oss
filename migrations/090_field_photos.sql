-- resumable
-- Field photos (CompanyCam parity, 2026-10-04): docs/superpowers/specs/2026-10-04-companycam-parity-design.md
-- "Data model" and the lane contract 2026-10-04-photos-contract.md. One migration for the whole photos lane.
-- A photo row holds the phone-made thumb (MEDIUMBLOB, about 400 px; the server has no image library) and points
-- at the original: first a file under FILE_STORAGE_DIR (storage_path, upload_status 'stored'), then the Drive copy
-- in <JobID>/Photos/ (drive_file_id, upload_status 'mirrored'). client_uuid makes an upload idempotent: a phone
-- that retries never makes a second row. job_id NULL = the "Needs job" bucket. deleted_at = trash (30 days).
-- Annotations are vector JSON; the original pixels are never changed. Photo events write field_log kind 'photo'.
CREATE TABLE IF NOT EXISTS field_photos (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  client_uuid CHAR(36) NOT NULL,
  kind ENUM('photo','video') NOT NULL DEFAULT 'photo',
  stage ENUM('before','during','after','damage','materials','other') NOT NULL DEFAULT 'other',
  taken_at DATETIME NULL,
  lat DECIMAL(9,6) NULL,
  lng DECIMAL(9,6) NULL,
  gps_accuracy_m INT NULL,
  device TEXT NULL,
  width INT NULL,
  height INT NULL,
  bytes BIGINT NULL,
  mime VARCHAR(100) NULL,
  original_name VARCHAR(255) NULL,
  sha256 CHAR(64) NULL,
  storage_path VARCHAR(512) NULL,
  thumb MEDIUMBLOB NULL,
  preview_path VARCHAR(512) NULL,
  drive_file_id VARCHAR(128) NULL,
  drive_url VARCHAR(512) NULL,
  upload_status ENUM('queued','stored','mirrored','failed') NOT NULL DEFAULT 'stored',
  caption TEXT NULL,
  caption_source ENUM('typed','voice','ai') NULL,
  annotations JSON NULL,
  annotated_thumb MEDIUMBLOB NULL,
  checklist_item_id BIGINT NULL,
  created_by INT NULL,
  archived_at DATETIME NULL,
  deleted_at DATETIME NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_photos_client_uuid (client_uuid),
  INDEX idx_field_photos_scope (workspace_id, project_id, deleted_at, id),
  INDEX idx_field_photos_job (job_id, id),
  INDEX idx_field_photos_taken (project_id, taken_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_tags (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  color VARCHAR(20) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_tags_name (project_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_photo_tags (
  photo_id BIGINT NOT NULL,
  tag_id BIGINT NOT NULL,
  PRIMARY KEY (photo_id, tag_id),
  INDEX idx_field_photo_tags_tag (tag_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_photo_comments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  photo_id BIGINT NOT NULL,
  job_id BIGINT NULL,
  author VARCHAR(120) NOT NULL,
  body TEXT NOT NULL,
  mentions JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_photo_comments_photo (photo_id, id),
  INDEX idx_field_photo_comments_scope (workspace_id, project_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_photo_pairs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  before_photo_id BIGINT NOT NULL,
  after_photo_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_photo_pairs_job (workspace_id, project_id, job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_share_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  kind ENUM('gallery','timeline','guest','showcase') NOT NULL,
  token CHAR(32) NOT NULL,
  title VARCHAR(160) NOT NULL DEFAULT '',
  photo_ids JSON NULL,
  allow_upload TINYINT(1) NOT NULL DEFAULT 0,
  allow_comment TINYINT(1) NOT NULL DEFAULT 0,
  expires_at DATETIME NULL,
  revoked_at DATETIME NULL,
  views INT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_share_links_token (token),
  INDEX idx_field_share_links_scope (workspace_id, project_id, job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_photo_reports (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  kind ENUM('photo_report','daily_log','progress_recap','walkthrough') NOT NULL DEFAULT 'photo_report',
  title VARCHAR(200) NOT NULL DEFAULT '',
  for_date DATE NULL,
  body_md MEDIUMTEXT NULL,
  photo_ids JSON NULL,
  ai_model VARCHAR(80) NULL,
  ai_input_tokens INT NULL,
  ai_output_tokens INT NULL,
  pdf_drive_id VARCHAR(128) NULL,
  public_token CHAR(32) NULL,
  status ENUM('draft','final') NOT NULL DEFAULT 'draft',
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_photo_reports_token (public_token),
  INDEX idx_field_photo_reports_job (workspace_id, project_id, job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_text_snippets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  body TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_text_snippets_scope (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS field_photo_views_daily (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  day DATE NOT NULL,
  user_id INT NOT NULL DEFAULT 0,
  photos INT NOT NULL DEFAULT 0,
  videos INT NOT NULL DEFAULT 0,
  comments INT NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, day, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- No webhook infrastructure exists in src/crm, so the design asks for this table; the delivery job is a later lane.
CREATE TABLE IF NOT EXISTS field_webhooks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  url VARCHAR(500) NOT NULL,
  secret VARCHAR(128) NOT NULL,
  events JSON NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_webhooks_scope (workspace_id, project_id, active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Camera GPS job picker: coordinates on jobs. lat/lng already exist since 079 (a duplicate column is skipped by the
-- migrator as already applied), so on most databases only geocoded_at is new. One column per statement on purpose.
ALTER TABLE field_jobs ADD COLUMN lat DECIMAL(9,6) NULL;
ALTER TABLE field_jobs ADD COLUMN lng DECIMAL(9,6) NULL;
ALTER TABLE field_jobs ADD COLUMN geocoded_at DATETIME NULL;
