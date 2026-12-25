-- resumable
-- Saved versions are private. A restored or AI-edited brief starts unapproved.
CREATE TABLE IF NOT EXISTS seo_launch_versions (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  brief JSON NOT NULL,
  origin VARCHAR(16) NOT NULL,
  author_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  approved_at DATETIME(3) NULL,
  approved_by INT NULL,
  site_id BIGINT NULL,
  PRIMARY KEY (workspace_id,project_id,revision)
) ENGINE=InnoDB;
