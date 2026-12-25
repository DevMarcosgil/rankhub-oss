-- 584_jobber_parity_closeout.sql
-- Additive, idempotent schema for Jobber parity closeout:
-- 1. Online booking -> Field assessment / one-off job rules & links
-- 2. Client Hub quote change-request records
-- 3. Quote follow-up policies & idempotent delivery/suppression log
-- Numbered 584 to sit cleanly after 581 (main), 582 (#721), and 583 (#736).

CREATE TABLE IF NOT EXISTS field_booking_link_rules (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  calendar_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  mode ENUM('off', 'assessment', 'one_off_job') NOT NULL DEFAULT 'off',
  default_arrival_window_min SMALLINT UNSIGNED NOT NULL DEFAULT 120,
  auto_create_visit TINYINT(1) NOT NULL DEFAULT 1,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fblr_scope_cal (workspace_id, project_id, calendar_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_booking_job_links (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  booking_id BIGINT UNSIGNED NOT NULL,
  calendar_id BIGINT UNSIGNED NULL,
  field_job_id BIGINT UNSIGNED NOT NULL,
  field_visit_id BIGINT UNSIGNED NULL,
  link_kind ENUM('assessment', 'one_off_job') NOT NULL DEFAULT 'assessment',
  idempotency_key VARCHAR(128) NOT NULL,
  scheduled_start DATETIME NULL,
  scheduled_end DATETIME NULL,
  arrival_window_label VARCHAR(80) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fbjl_scope_booking (workspace_id, project_id, booking_id),
  UNIQUE KEY uq_fbjl_scope_idem (workspace_id, project_id, idempotency_key),
  KEY idx_fbjl_job (workspace_id, project_id, field_job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_quote_change_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  proposal_id BIGINT UNSIGNED NOT NULL,
  field_job_id BIGINT UNSIGNED NULL,
  portal_link_id BIGINT UNSIGNED NULL,
  requester_name VARCHAR(160) NOT NULL DEFAULT '',
  message TEXT NOT NULL,
  status ENUM('open', 'reviewed', 'resolved', 'dismissed') NOT NULL DEFAULT 'open',
  resolution_note VARCHAR(500) NOT NULL DEFAULT '',
  task_id BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at DATETIME NULL,
  resolved_by BIGINT UNSIGNED NULL,
  KEY idx_fqcr_scope_proposal (workspace_id, project_id, proposal_id, status),
  KEY idx_fqcr_scope_job (workspace_id, project_id, field_job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_quote_followup_policies (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  cadence_days_json VARCHAR(255) NOT NULL DEFAULT '[2,5,10]',
  max_reminders SMALLINT UNSIGNED NOT NULL DEFAULT 3,
  stop_on_reply TINYINT(1) NOT NULL DEFAULT 1,
  stop_on_change_request TINYINT(1) NOT NULL DEFAULT 1,
  stop_on_closed TINYINT(1) NOT NULL DEFAULT 1,
  updated_by BIGINT UNSIGNED NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fqfp_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS field_quote_followup_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  proposal_id BIGINT UNSIGNED NOT NULL,
  step_number SMALLINT UNSIGNED NOT NULL,
  status ENUM('queued', 'suppressed', 'skipped') NOT NULL DEFAULT 'queued',
  suppression_reason VARCHAR(64) NOT NULL DEFAULT '',
  dedupe_key VARCHAR(128) NOT NULL,
  scheduled_for DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_fqfl_proposal_step (workspace_id, project_id, proposal_id, step_number),
  UNIQUE KEY uq_fqfl_dedupe (workspace_id, project_id, dedupe_key),
  KEY idx_fqfl_scope_status (workspace_id, project_id, status, scheduled_for)
) ENGINE=InnoDB;
