-- resumable
-- Workspace-level agency operations. Request ids are scoped to the originating agency.
CREATE TABLE IF NOT EXISTS agency_intake (
  workspace_id INT NOT NULL PRIMARY KEY,
  paused TINYINT(1) NOT NULL DEFAULT 0,
  updated_by INT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS agency_provisions (
  workspace_id INT NOT NULL,
  request_hash CHAR(64) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  sub_workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, request_hash)
) ENGINE=InnoDB;
-- Policy content never changes in place. Approval belongs to one specific revision.
-- Publication records the exact verified host and domain row (0 = configured platform).
CREATE TABLE IF NOT EXISTS agency_trust_revisions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  body MEDIUMTEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  approved_by INT NULL,
  approved_at DATETIME(3) NULL,
  domain_id BIGINT NULL,
  hostname VARCHAR(253) NULL,
  brand_name VARCHAR(120) NULL,
  published_by INT NULL,
  published_at DATETIME(3) NULL,
  withdrawn_by INT NULL,
  withdrawn_at DATETIME(3) NULL,
  KEY idx_trust_versions (workspace_id, kind, id),
  KEY idx_trust_host (workspace_id, domain_id, published_at)
) ENGINE=InnoDB;
