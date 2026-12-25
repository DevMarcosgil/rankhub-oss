-- resumable
-- W10.9 D-A1-063: Project Lists. A list is one body of work the team tracks together ("Johnson roof tear-off", "Spring open houses").
-- Additive: a new table only. private=1 lists are seen by their maker and by owners and admins. Lists are archived, never deleted.
CREATE TABLE IF NOT EXISTS crm_project_lists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT NOT NULL,
  project_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  private TINYINT(1) NOT NULL DEFAULT 0,
  created_by BIGINT NULL,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_crm_project_lists_scope (workspace_id, project_id, archived_at)
);
