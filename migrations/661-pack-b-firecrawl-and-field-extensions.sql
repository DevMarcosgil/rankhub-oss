-- Pack B (661): Firecrawl (dark crawl/extract queue), JobNimbus Missing-Tier Boards, Bluebeam Missing-Tier Sets & Slip-Sheeting
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_b_firecrawl_jobs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_mode VARCHAR(24) NOT NULL DEFAULT 'scrape',
  target_url VARCHAR(512) NOT NULL,
  extract_schema_json LONGTEXT NULL,
  result_markdown LONGTEXT NULL,
  result_json LONGTEXT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'queued_dark',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pb_fc_scope (workspace_id, project_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_b_jobnimbus_boards (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  board_name VARCHAR(160) NOT NULL,
  entity_type VARCHAR(32) NOT NULL DEFAULT 'job',
  columns_json LONGTEXT NOT NULL,
  automation_rules_json LONGTEXT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pb_jn_board (workspace_id, project_id, entity_type)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_b_bluebeam_sets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  job_id BIGINT UNSIGNED NULL,
  set_name VARCHAR(180) NOT NULL,
  revision_label VARCHAR(48) NOT NULL DEFAULT 'Rev 0',
  sheets_json LONGTEXT NOT NULL,
  punch_keys_json LONGTEXT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pb_bb_set (workspace_id, project_id, job_id)
) ENGINE=InnoDB;
