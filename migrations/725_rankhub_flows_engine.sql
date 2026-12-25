-- Migration 725: RankHub Flows (Native n8n-Parity Workflow Automation Engine)
-- Extends shipped spines: crm_contacts, field_jobs, field_estimates, field_workspace_kv, Today/Needs Attention
-- MariaDB 10.6+/12 contract: bare ENGINE=InnoDB; zero CHARSET/COLLATE; workspace_id & project_id INT NOT NULL;
-- BIGINT satellite keys; INT user keys; CHAR(6) token/secret hints; zero DROP.

CREATE TABLE IF NOT EXISTS va_flow_workflows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(180) NOT NULL,
  slug VARCHAR(140) NOT NULL,
  description VARCHAR(500) NULL,
  status ENUM('draft', 'active', 'paused', 'archived') NOT NULL DEFAULT 'draft',
  trigger_kind ENUM('manual', 'webhook', 'schedule', 'rankhub_event') NOT NULL DEFAULT 'manual',
  trigger_event_key VARCHAR(120) NULL,
  schedule_cron VARCHAR(120) NULL,
  webhook_token_hash CHAR(64) NULL,
  webhook_token_hint CHAR(6) NULL,
  external_live_enabled TINYINT(1) NOT NULL DEFAULT 0,
  version_num INT NOT NULL DEFAULT 1,
  graph_json LONGTEXT NOT NULL,
  settings_json LONGTEXT NULL,
  pin_data_json LONGTEXT NULL,
  created_by_user_id INT NULL,
  updated_by_user_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_vfw_ws_proj_slug (workspace_id, project_id, slug),
  KEY idx_vfw_ws_proj_status (workspace_id, project_id, status),
  KEY idx_vfw_trigger_event (workspace_id, project_id, trigger_kind, trigger_event_key),
  KEY idx_vfw_webhook_hint (webhook_token_hint)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_executions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  workflow_version INT NOT NULL DEFAULT 1,
  trigger_source ENUM('manual', 'test_run', 'webhook', 'schedule', 'rankhub_event', 'replay', 'approval_resume') NOT NULL DEFAULT 'manual',
  status ENUM('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'canceled') NOT NULL DEFAULT 'queued',
  mode ENUM('dry_run', 'live') NOT NULL DEFAULT 'dry_run',
  triggered_by_user_id INT NULL,
  input_json LONGTEXT NULL,
  run_data_json LONGTEXT NULL,
  summary_json LONGTEXT NULL,
  error_node_id VARCHAR(120) NULL,
  error_message VARCHAR(1000) NULL,
  started_at DATETIME NULL,
  finished_at DATETIME NULL,
  duration_ms INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_vfe_ws_proj_wf (workspace_id, project_id, workflow_id),
  KEY idx_vfe_status_created (workspace_id, project_id, status, created_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_approvals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  execution_id BIGINT NOT NULL,
  node_id VARCHAR(120) NOT NULL,
  node_name VARCHAR(180) NOT NULL,
  action_kind VARCHAR(80) NOT NULL,
  title VARCHAR(220) NOT NULL,
  summary VARCHAR(500) NULL,
  draft_payload_json LONGTEXT NOT NULL,
  status ENUM('pending', 'approved', 'rejected', 'expired') NOT NULL DEFAULT 'pending',
  approved_by_user_id INT NULL,
  decision_note VARCHAR(500) NULL,
  decided_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_vfa_ws_proj_status (workspace_id, project_id, status, created_at),
  KEY idx_vfa_exec (execution_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_credentials (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  provider_key VARCHAR(80) NOT NULL,
  label VARCHAR(160) NOT NULL,
  secret_hint CHAR(6) NULL,
  encrypted_blob LONGTEXT NULL,
  status ENUM('configured', 'disabled', 'revoked') NOT NULL DEFAULT 'disabled',
  created_by_user_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_vfc_ws_proj_provider (workspace_id, project_id, provider_key)
) ENGINE=InnoDB;
