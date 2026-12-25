-- resumable
-- A saved forecast is immutable. Decisions, milestone changes and actuals append separately.
CREATE TABLE IF NOT EXISTS ros_hiring_plans (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  created_by INT NOT NULL,
  request_id CHAR(36) NOT NULL,
  role_name VARCHAR(80) NOT NULL,
  forecast MEDIUMTEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_hiring_request (workspace_id,project_id,request_id),
  INDEX idx_hiring_project (workspace_id,project_id,id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_hiring_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  plan_id BIGINT NOT NULL,
  actor_id INT NOT NULL,
  sequence_no INT NOT NULL,
  kind VARCHAR(20) NOT NULL,
  details TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_hiring_sequence (workspace_id,project_id,plan_id,sequence_no)
) ENGINE=InnoDB;
