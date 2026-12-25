-- resumable
CREATE TABLE IF NOT EXISTS field_fence_measurements (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  runs JSON NOT NULL,
  total_ft DECIMAL(12,2) NOT NULL,
  revision INT NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, job_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
