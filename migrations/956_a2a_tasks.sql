-- G-03 A2A delegation surface (2026-12-28): one row per task a peer agent
-- delegated to a workspace at POST /a2a (message/send). The row is the
-- acceptance record: state starts 'submitted' (the A2A TaskState spelling)
-- and the workspace works the task under its own harness gates; this table
-- never executes business work by itself. Workspace+project scoped like
-- every other RankHub table. Additive and idempotent; MariaDB 10.11.
-- NOTE (merge train): G-17 also has a claim on number 954 — the train
-- renumbers one of them at merge; this file's content is number-agnostic.
CREATE TABLE IF NOT EXISTS a2a_tasks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  task_id VARCHAR(64) NOT NULL,
  context_id VARCHAR(128) NULL,
  skill_id VARCHAR(24) NOT NULL, -- estimate | dispatch | follow-up
  state VARCHAR(20) NOT NULL DEFAULT 'submitted', -- A2A TaskState: submitted | working | input-required | completed | canceled | failed | rejected | auth-required
  message_json TEXT NULL,
  result_json TEXT NULL,
  created_by_user_id INT NULL,
  api_key_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_a2a_tasks_task (workspace_id, task_id),
  INDEX idx_a2a_tasks_queue (workspace_id, project_id, state, id)
);
