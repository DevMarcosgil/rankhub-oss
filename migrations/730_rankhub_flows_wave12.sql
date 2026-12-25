-- Migration 730: RankHub Flows Wave 12 (Multi-Environment Promotion Releases: dev -> staging -> prod)
-- MariaDB 10.6+/12 compatible: bare ENGINE=InnoDB;, no DEFAULT CHARSET/COLLATE, no DROP statements.

CREATE TABLE IF NOT EXISTS va_flow_env_releases (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  environment VARCHAR(24) NOT NULL,
  release_num INT NOT NULL,
  graph_sha256 CHAR(64) NOT NULL,
  graph_json LONGTEXT NOT NULL,
  release_notes VARCHAR(255) NULL,
  promoted_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_flow_env_release (workspace_id, project_id, workflow_id, environment, release_num),
  KEY idx_flow_env_releases_lookup (workspace_id, project_id, workflow_id, environment)
) ENGINE=InnoDB;
