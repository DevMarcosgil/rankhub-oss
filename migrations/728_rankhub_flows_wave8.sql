-- Migration 728: RankHub Flows Wave 8-9 (Wait-for-Webhook Resume Tokens, Workflow Tags, and Dead-Letter Queue)
-- MariaDB 10.6+/12 compatible: bare ENGINE=InnoDB;, no DEFAULT CHARSET/COLLATE, no DROP statements.

CREATE TABLE IF NOT EXISTS va_flow_wait_tokens (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  execution_id BIGINT NOT NULL,
  node_name VARCHAR(180) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'waiting',
  expires_at DATETIME NULL,
  resumed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_flow_wait_token_hash (token_hash),
  KEY idx_flow_wait_scope (workspace_id, project_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_tags (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tag_name VARCHAR(80) NOT NULL,
  color VARCHAR(32) NOT NULL DEFAULT 'slate',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_flow_tag_name (workspace_id, project_id, tag_name),
  KEY idx_flow_tags_scope (workspace_id, project_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_workflow_tags (
  workflow_id BIGINT NOT NULL,
  tag_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workflow_id, tag_id),
  KEY idx_flow_wf_tags_scope (workspace_id, project_id, tag_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_dlq (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  execution_id BIGINT NULL,
  error_message TEXT NOT NULL,
  payload_json LONGTEXT NOT NULL,
  attempts INT NOT NULL DEFAULT 1,
  status VARCHAR(32) NOT NULL DEFAULT 'dead',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  replayed_at DATETIME NULL,
  PRIMARY KEY (id),
  KEY idx_flow_dlq_scope (workspace_id, project_id, status)
) ENGINE=InnoDB;
