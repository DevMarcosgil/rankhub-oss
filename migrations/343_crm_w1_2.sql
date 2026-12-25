-- resumable
-- GoHighLevel parity W1.2 (bulk actions, followers, opportunities, tags, tasks). Additive and replay-safe: no existing row is rewritten.
--   crm_tasks.contact_id          now NULL-able: an internal task belongs to nobody's contact record (existing rows keep their contact)
--   crm_tasks.board_status        the column a task sits in on the task board: todo or doing (done is completed_at, as before)
--   crm_tasks.series_id           the first task of a repeating series; every later occurrence carries it. NULL = not in a series
--   crm_task_assignees            more than one person on a task (up to 10); crm_tasks.assignee_id stays the first person
--   crm_task_comments             a comment thread on a task
--   crm_trash                     a deleted task, company, record, deal or pipeline as JSON, so it can be restored with its own id
--   crm_bulk_runs                 the history of bulk runs: what was run, on what, how many matched and changed, who, when, status
--   crm_deal_followers            team members following a deal (up to 10); crm_contact_followers (migration 281) is the contact twin
--   crm_deal_lists                saved deal views (smart lists for opportunities): pipeline, filters, board or list layout
ALTER TABLE crm_tasks MODIFY contact_id BIGINT NULL;
ALTER TABLE crm_tasks ADD COLUMN board_status VARCHAR(12) NOT NULL DEFAULT 'todo';
ALTER TABLE crm_tasks ADD COLUMN series_id BIGINT NULL;
ALTER TABLE crm_tasks ADD INDEX idx_crm_tasks_series (workspace_id, series_id);

CREATE TABLE IF NOT EXISTS crm_task_assignees (
  task_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (task_id, user_id),
  INDEX idx_crm_task_assignees (workspace_id, project_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_task_comments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  task_id BIGINT NOT NULL,
  user_id INT NULL,
  body TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_task_comments (workspace_id, project_id, task_id, id)
);

CREATE TABLE IF NOT EXISTS crm_trash (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  entity_id BIGINT NOT NULL,
  label VARCHAR(190) NOT NULL DEFAULT '',
  payload MEDIUMTEXT NOT NULL,
  deleted_by INT NULL,
  deleted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  restored_at DATETIME(3) NULL,
  INDEX idx_crm_trash (workspace_id, project_id, kind, restored_at, id)
);

CREATE TABLE IF NOT EXISTS crm_bulk_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  object_kind VARCHAR(16) NOT NULL,
  op VARCHAR(32) NOT NULL,
  detail VARCHAR(255) NOT NULL DEFAULT '',
  matched INT NOT NULL DEFAULT 0,
  changed INT NOT NULL DEFAULT 0,
  status VARCHAR(12) NOT NULL DEFAULT 'done',
  error VARCHAR(255) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_bulk_runs (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS crm_deal_followers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  opportunity_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_deal_follower (opportunity_id, user_id),
  INDEX idx_crm_deal_follower (workspace_id, project_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_deal_lists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  pipeline_id BIGINT NULL,
  layout VARCHAR(8) NOT NULL DEFAULT 'board',
  filters TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_deal_list (project_id, name),
  INDEX idx_crm_deal_lists (workspace_id, project_id)
);
