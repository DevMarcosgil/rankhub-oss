-- Pack C (672): In-Build Items (Citation Tiering, Dark IndexNow Queue, AI Optimizer Queue v2) & 14-Category Tracker
-- Additive, idempotent MariaDB DDL.

CREATE TABLE IF NOT EXISTS pack_c_indexnow_queue (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  target_url VARCHAR(512) NOT NULL,
  change_reason VARCHAR(64) NOT NULL DEFAULT 'content_update',
  status VARCHAR(24) NOT NULL DEFAULT 'queued_dark',
  queued_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pc_idxnow_scope (workspace_id, project_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pack_c_optimizer_queue_v2 (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  baseline_id BIGINT UNSIGNED NOT NULL,
  category_slug VARCHAR(64) NOT NULL,
  idea_code VARCHAR(32) NULL,
  target_url VARCHAR(512) NULL,
  target_engines_json TEXT NOT NULL,
  recommended_action TEXT NOT NULL,
  source_label VARCHAR(48) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_pc_optq_scope (workspace_id, project_id, category_slug, status)
) ENGINE=InnoDB;
