-- resumable
-- Only confirmed API requests need a replay key. Calendar tasks created in the browser stay unchanged.
CREATE TABLE IF NOT EXISTS pm_task_requests (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  request_uuid CHAR(36) NOT NULL,
  task_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,request_uuid),
  UNIQUE KEY pm_task_request_task (workspace_id,project_id,task_id)
) ENGINE=InnoDB;
