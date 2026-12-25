-- resumable
-- 132_r12_crm.sql (r12 CRM track, 2026-10-06).
-- BUG-057: CRM records can be deleted (owner/admin; a task also by its assignee or creator). A contact is soft-deleted:
-- deleted_at/deleted_by are set (with archived_at, so every list that hides archived contacts hides it too) and every
-- list, export, count, REST and MCP read leaves it out; its activity history stays. crm_tasks.created_by records who
-- made a task (backfilled from the task.created activity row) so the creator may delete it.
-- BQ-18: crm_workflows.canvas_layout holds the workflow canvas node positions (JSON { step_id: {x, y} }); the step
-- order and config stay in draft_definition, which the canvas and the form builder both edit.
-- One ADD COLUMN / ADD INDEX per statement (the runner skips one already applied) and an UPDATE guarded by its WHERE,
-- so a replay after a crash is safe. Works on MySQL 8 and MariaDB 10.11.
ALTER TABLE crm_contacts ADD COLUMN deleted_at DATETIME(3) NULL;
ALTER TABLE crm_contacts ADD COLUMN deleted_by INT NULL;
ALTER TABLE crm_contacts ADD INDEX idx_crm_contacts_deleted (workspace_id, project_id, deleted_at);
ALTER TABLE crm_tasks ADD COLUMN created_by INT NULL;
UPDATE crm_tasks t JOIN crm_activity a ON a.entity_id=t.id AND a.workspace_id=t.workspace_id AND a.action='task.created' SET t.created_by=a.actor_id WHERE t.created_by IS NULL AND a.actor_id IS NOT NULL;
ALTER TABLE crm_workflows ADD COLUMN canvas_layout TEXT NULL;
