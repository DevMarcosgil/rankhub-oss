-- KW Wave 2 F7b (Dec 24, 2026): the workspace's default assignee for
-- workflow-created tasks. When a workflow add_task / manual_action step
-- names no assignee, execution falls back to this user (verified a member
-- of the workspace at run time; a stale id falls back to unassigned, never
-- to a stranger). NULL = no default, the pre-F7 behaviour. Additive.
ALTER TABLE crm_workspace_settings ADD COLUMN workflow_default_assignee INT NULL;
