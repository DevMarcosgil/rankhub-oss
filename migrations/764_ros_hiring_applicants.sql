-- resumable
-- A generated reference only. No applicant names, contact fields, files or free-text notes.
-- Worker links are assigned after acceptance. A worker may have one active onboarding
-- in a project. Ending that assignment releases the link without altering Field records.
CREATE TABLE IF NOT EXISTS ros_hiring_applicants (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  plan_id BIGINT NOT NULL,
  stage VARCHAR(20) NOT NULL,
  ratings JSON NULL,
  reason VARCHAR(24) NULL,
  start_day DATE NULL,
  worker_id BIGINT NULL,
  backup_id BIGINT NULL,
  owner_backup_id INT NULL,
  training JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_hiring_pipeline (workspace_id,project_id,plan_id,stage,id),
  UNIQUE KEY uq_onboarding_worker (workspace_id,project_id,worker_id)
) ENGINE=InnoDB;
