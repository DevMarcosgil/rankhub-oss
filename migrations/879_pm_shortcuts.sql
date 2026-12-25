-- resumable
-- Personal preferences only. Persist internal tool keys, never arbitrary links or property identifiers.
CREATE TABLE IF NOT EXISTS pm_shortcuts (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  choices VARCHAR(255) NOT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 1,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,user_id)
) ENGINE=InnoDB;
