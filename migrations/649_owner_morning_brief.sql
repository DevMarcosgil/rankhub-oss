-- 649_owner_morning_brief.sql
-- Daily Owner Morning Brief snapshots (Law 6: data + one-tap draft action, zero auto-send).

CREATE TABLE IF NOT EXISTS owner_morning_briefs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  brief_date DATE NOT NULL,
  priority_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  brief_json LONGTEXT NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_omb_scope_date (workspace_id, project_id, brief_date)
) ENGINE=InnoDB;
