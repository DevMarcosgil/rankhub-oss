-- Migration 729: RankHub Flows Wave 10-11 (Immutable Audit Log & Declarative Custom Node Manifests)
-- MariaDB 10.6+/12 compatible: bare ENGINE=InnoDB;, no DEFAULT CHARSET/COLLATE, no DROP statements.

CREATE TABLE IF NOT EXISTS va_flow_audit_log (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NULL,
  actor_role VARCHAR(32) NOT NULL DEFAULT 'owner',
  action VARCHAR(80) NOT NULL,
  resource_type VARCHAR(64) NOT NULL,
  resource_id VARCHAR(120) NULL,
  details_json LONGTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_flow_audit_scope (workspace_id, project_id, created_at),
  KEY idx_flow_audit_action (workspace_id, project_id, action)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_flow_custom_nodes (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  node_type VARCHAR(120) NOT NULL,
  label VARCHAR(160) NOT NULL,
  description VARCHAR(255) NULL,
  manifest_json LONGTEXT NOT NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_flow_custom_node_type (workspace_id, project_id, node_type),
  KEY idx_flow_custom_nodes_scope (workspace_id, project_id)
) ENGINE=InnoDB;
