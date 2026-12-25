-- resumable
-- Roofr RX-w1-33 (2026-11-27). Additive. Tasks inline on the job page.
-- crm_tasks.is_blocking: 1 when the task blocks the job (the "Blocking" flag on the task's pencil edit). Every task made before this reads 0.
-- crm_tasks.sort_order: the position the user gave the task on the job's list (drag handle or Move up / Move down). NULL = never ordered by hand;
-- the job's list keeps its old order (open first, by due date) for those, and ordered tasks come before them.
ALTER TABLE crm_tasks ADD COLUMN is_blocking TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE crm_tasks ADD COLUMN sort_order INT NULL;
