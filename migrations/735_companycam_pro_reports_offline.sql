-- Migration 726: CompanyCam Pro Wave 3 (Branded Photo Reports, Guest Upload Magic Links, Offline Sync Queue, Activity Feed & Dark Webhooks)
-- MariaDB 10.6+/12 compatible bare InnoDB DDL.

CREATE TABLE IF NOT EXISTS ccam_generated_reports (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  report_type VARCHAR(40) NOT NULL DEFAULT 'photo_report',
  title VARCHAR(180) NOT NULL,
  brand_key VARCHAR(32) NOT NULL DEFAULT 'default',
  config_json LONGTEXT NOT NULL,
  html_snapshot LONGTEXT NULL,
  photo_count INT NOT NULL DEFAULT 0,
  share_token_hash CHAR(64) NULL,
  share_token_hint CHAR(6) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccam_reports_job (workspace_id, project_id, job_id, status),
  KEY idx_ccam_reports_hash (share_token_hash)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_guest_upload_links (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  label VARCHAR(160) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint CHAR(6) NOT NULL,
  require_moderation TINYINT(1) NOT NULL DEFAULT 1,
  max_uploads INT NOT NULL DEFAULT 50,
  upload_count INT NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'active',
  expires_at DATETIME NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ccam_guest_hash (token_hash),
  KEY idx_ccam_guest_job (workspace_id, project_id, job_id, status),
  KEY idx_ccam_guest_hint (token_hint)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_offline_sync_queue (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  user_id INT NULL,
  idempotency_key VARCHAR(120) NOT NULL,
  content_sha256 CHAR(64) NULL,
  filename VARCHAR(255) NOT NULL,
  mime_type VARCHAR(80) NOT NULL DEFAULT 'image/jpeg',
  size_bytes BIGINT NOT NULL DEFAULT 0,
  metadata_json LONGTEXT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'queued',
  attempts INT NOT NULL DEFAULT 0,
  last_error VARCHAR(255) NULL,
  next_retry_at DATETIME NULL,
  synced_photo_id BIGINT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ccam_sync_idem (workspace_id, project_id, idempotency_key),
  KEY idx_ccam_sync_status (workspace_id, project_id, status, next_retry_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_activity_feed (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NULL,
  photo_id BIGINT NULL,
  actor_user_id INT NULL,
  actor_name VARCHAR(120) NOT NULL,
  event_type VARCHAR(48) NOT NULL,
  summary VARCHAR(255) NOT NULL,
  payload_json LONGTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccam_feed_scope (workspace_id, project_id, created_at),
  KEY idx_ccam_feed_job (workspace_id, project_id, job_id, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ccam_webhooks (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  target_url VARCHAR(500) NOT NULL,
  events_json TEXT NOT NULL,
  secret_hash CHAR(64) NULL,
  secret_hint CHAR(6) NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccam_webhooks_scope (workspace_id, project_id, enabled)
) ENGINE=InnoDB;
