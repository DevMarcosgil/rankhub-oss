-- resumable
-- 585_roofr_2026_features.sql
-- Additive, idempotent schema for 2026 Roofr parity features:
-- 1. Blocking tasks (stage-advance lock)
-- 2. Repeating Field calendar events
-- 3. Structured Job IDs / sequence counter
-- 4. Proposal material quantity rounding rules
-- 5. Automatic platform / processing fee pass-through settings
-- Numbered 585 cleanly after 583 (#736) and 584 (#739 Jobber).

CREATE TABLE IF NOT EXISTS field_blocking_tasks (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  field_job_id BIGINT UNSIGNED NOT NULL,
  task_id BIGINT UNSIGNED NULL,
  title VARCHAR(180) NOT NULL DEFAULT '',
  status ENUM('open', 'done', 'waived') NOT NULL DEFAULT 'open',
  waived_by BIGINT UNSIGNED NULL,
  waived_reason VARCHAR(255) NOT NULL DEFAULT '',
  completed_at DATETIME NULL,
  blocks_stage_key VARCHAR(64) NOT NULL DEFAULT '*',
  is_blocking TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fbt_scope_task (workspace_id, project_id, task_id),
  KEY idx_fbt_job (workspace_id, project_id, field_job_id, is_blocking)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_calendar_recurrences (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  source_event_id BIGINT UNSIGNED NOT NULL,
  frequency ENUM('daily', 'weekly', 'biweekly', 'monthly') NOT NULL DEFAULT 'weekly',
  interval_count SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  by_weekday VARCHAR(32) NOT NULL DEFAULT '',
  max_occurrences SMALLINT UNSIGNED NULL,
  until_date DATE NULL,
  excluded_dates_json TEXT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fcr_scope_event (workspace_id, project_id, source_event_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_job_id_sequences (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  prefix VARCHAR(16) NOT NULL DEFAULT 'JOB',
  include_year TINYINT(1) NOT NULL DEFAULT 1,
  pad_width TINYINT UNSIGNED NOT NULL DEFAULT 4,
  next_number INT UNSIGNED NOT NULL DEFAULT 1,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fjis_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_job_codes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  field_job_id BIGINT UNSIGNED NOT NULL,
  job_code VARCHAR(40) NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fjc_job (workspace_id, project_id, field_job_id),
  UNIQUE KEY uq_fjc_code (workspace_id, project_id, job_code)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_platform_fee_policies (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  mode ENUM('off', 'pass_through', 'absorb', 'build_in') NOT NULL DEFAULT 'off',
  rate_bp SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  flat_cents INT UNSIGNED NOT NULL DEFAULT 0,
  cap_cents INT UNSIGNED NULL,
  applies_to_methods VARCHAR(120) NOT NULL DEFAULT 'card',
  line_label VARCHAR(120) NOT NULL DEFAULT 'Processing & platform fee',
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fpfp_scope (workspace_id, project_id)
) ENGINE=InnoDB;

ALTER TABLE crm_documents ADD COLUMN IF NOT EXISTS roofr_fee_method VARCHAR(20) NOT NULL DEFAULT 'card';
ALTER TABLE crm_documents ADD COLUMN IF NOT EXISTS roofr_fee_cents BIGINT UNSIGNED NOT NULL DEFAULT 0;
ALTER TABLE crm_documents ADD COLUMN IF NOT EXISTS roofr_fee_label VARCHAR(120) NULL;
