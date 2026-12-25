-- resumable
-- W10.9 D-A1-063: the work items on a Project List. status is one of todo, doing, waiting, done (fixed set, checked in code).
-- Additive: a new table only. Items are archived, never deleted. contact_id optionally ties an item to a contact of the same project.
CREATE TABLE IF NOT EXISTS crm_project_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  list_id BIGINT NOT NULL,
  title VARCHAR(200) NOT NULL,
  notes TEXT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'todo',
  assignee_id BIGINT NULL,
  due_date DATE NULL,
  contact_id BIGINT NULL,
  created_by BIGINT NULL,
  done_at DATETIME(3) NULL,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY idx_crm_project_items_list (workspace_id, project_id, list_id, archived_at, status),
  KEY idx_crm_project_items_assignee (workspace_id, project_id, assignee_id)
);
