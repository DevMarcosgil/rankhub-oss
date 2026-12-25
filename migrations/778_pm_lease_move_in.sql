-- resumable
-- Manual coordination only. The absence of a row means the task is still open.
CREATE TABLE IF NOT EXISTS pm_lease_move_in (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  lease_id BIGINT NOT NULL,
  task_key VARCHAR(24) NOT NULL,
  task_state VARCHAR(12) NOT NULL DEFAULT 'open',
  responsible VARCHAR(16) NOT NULL,
  due_on DATE NULL,
  revision INT UNSIGNED NOT NULL,
  updated_by INT NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (workspace_id, project_id, lease_id, task_key)
) ENGINE=InnoDB;
