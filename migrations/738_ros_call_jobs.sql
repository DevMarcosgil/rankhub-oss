-- resumable
-- One job per originating call, even if the save response was lost.
CREATE TABLE IF NOT EXISTS ros_call_jobs (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  call_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, call_id),
  KEY ros_call_job (workspace_id, project_id, job_id)
) ENGINE=InnoDB;
