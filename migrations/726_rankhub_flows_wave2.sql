-- Migration 726: RankHub Flows Wave 2 (Version History, Reusable AI Agents, Durable Scheduler)
-- MariaDB 10.6+ / 12 compatible: bare ENGINE=InnoDB;, workspace_id INT NOT NULL, project_id INT NOT NULL,
-- BIGINT satellite keys, INT user keys, zero DROP / DEFAULT CHARSET / COLLATE.

CREATE TABLE IF NOT EXISTS va_flow_versions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  version_num INT NOT NULL,
  change_summary VARCHAR(240) NULL,
  graph_json LONGTEXT NOT NULL,
  settings_json LONGTEXT NULL,
  created_by_user_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_va_flow_versions_wf_ver (workflow_id, version_num),
  KEY idx_va_flow_versions_scope (workspace_id, project_id, workflow_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_agents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(180) NOT NULL,
  slug VARCHAR(120) NOT NULL,
  description VARCHAR(500) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  model_hint VARCHAR(80) NOT NULL DEFAULT 'claude-sonnet',
  system_prompt LONGTEXT NOT NULL,
  allowed_tools_json LONGTEXT NULL,
  confidence_threshold DECIMAL(4,3) NOT NULL DEFAULT 0.800,
  version_num INT NOT NULL DEFAULT 1,
  archived_at DATETIME NULL,
  created_by_user_id INT NULL,
  updated_by_user_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_va_flow_agents_slug (workspace_id, project_id, slug),
  KEY idx_va_flow_agents_scope_status (workspace_id, project_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_schedules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  cron_expr VARCHAR(120) NOT NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'America/New_York',
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  next_run_at DATETIME NOT NULL,
  last_run_at DATETIME NULL,
  last_execution_id BIGINT NULL,
  locked_by VARCHAR(96) NULL,
  locked_until DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_va_flow_schedules_wf (workflow_id),
  KEY idx_va_flow_schedules_due (enabled, next_run_at),
  KEY idx_va_flow_schedules_scope (workspace_id, project_id)
) ENGINE=InnoDB;
