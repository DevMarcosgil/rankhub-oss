-- resumable
-- GoHighLevel parity W4.2 (workflow actions on contacts and the CRM). Additive and replay-safe.
--   crm_workflow_rotation   where an Assign to User step in round-robin mode stopped: the user it assigned last, per workflow step.
--                           The next run takes the next user in the step's list and wraps round to the first.
CREATE TABLE IF NOT EXISTS crm_workflow_rotation (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  workflow_id BIGINT NOT NULL,
  step_id VARCHAR(40) NOT NULL,
  last_user_id INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, workflow_id, step_id)
);
