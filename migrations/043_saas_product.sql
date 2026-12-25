CREATE TABLE IF NOT EXISTS project_connections (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(32) NOT NULL,
  encrypted_config JSON NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, project_id, kind)
);

CREATE TABLE IF NOT EXISTS google_project_targets (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id VARCHAR(64) NULL,
  site_url VARCHAR(255) NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, project_id)
);

-- The old workspace pick belongs only to its first project, never every site.
INSERT IGNORE INTO google_project_targets (workspace_id, project_id, property_id, site_url)
SELECT c.workspace_id, p.id,
  NULLIF(JSON_UNQUOTE(JSON_EXTRACT(c.config, '$.propertyId')), 'null'),
  NULLIF(JSON_UNQUOTE(JSON_EXTRACT(c.config, '$.siteUrl')), 'null')
FROM connectors c JOIN projects p ON p.id = (SELECT MIN(p2.id) FROM projects p2 WHERE p2.workspace_id = c.workspace_id)
WHERE c.kind = 'google' AND (JSON_EXTRACT(c.config, '$.propertyId') IS NOT NULL OR JSON_EXTRACT(c.config, '$.siteUrl') IS NOT NULL);

CREATE TABLE IF NOT EXISTS customer_actions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(191) NOT NULL,
  details TEXT NULL,
  source_url VARCHAR(2048) NULL,
  observed_at DATETIME NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  priority VARCHAR(16) NOT NULL DEFAULT 'medium',
  assigned_user_id INT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_customer_actions_ws (workspace_id, project_id, status)
);
