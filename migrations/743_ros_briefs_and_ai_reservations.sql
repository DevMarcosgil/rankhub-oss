-- resumable
-- An immutable snapshot for every decision. No edits to jobs, approvals or Books.
CREATE TABLE IF NOT EXISTS ros_job_brief_revisions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  action VARCHAR(12) NOT NULL,
  outcome VARCHAR(500) NOT NULL,
  may_do TEXT NOT NULL,
  ask_first TEXT NOT NULL,
  deadline DATE NOT NULL,
  cadence VARCHAR(12) NOT NULL,
  next_check DATE NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_ros_brief_revision (workspace_id, project_id, job_id, revision),
  KEY idx_ros_brief_timeline (workspace_id, project_id, created_at, id),
  KEY idx_ros_brief_due (workspace_id, project_id, next_check)
) ENGINE=InnoDB;

-- NULL = unrelated spend. Zero holds the estimate until the AI usage row exists.
ALTER TABLE spend_reservations ADD COLUMN crm_ai_usage_id BIGINT NULL;
