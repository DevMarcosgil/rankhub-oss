-- 247_crm_workflow_wait_modes.sql (CRM workflow canvas editor, 2026-10-17).
-- Wait steps gain modes (until a date, until a reply, until an event). A run that waits for a reply or an event keeps
-- what it waits for on its own row: wait_event is the event type, wait_step_id the Wait step, wait_timeout_step the step
-- to take when the wait times out ('' = carry on the same path, 'end' = finish), wait_result is set to 'event' by the
-- event that wakes it. next_run_at stays the deadline. A run with wait_event NULL waits as before (a plain duration or
-- date). The mode settings themselves live in the workflow definition JSON (steps[].config), not in columns.
-- Resumable: one ADD COLUMN / ADD INDEX per statement, the runner skips one already applied.
-- resumable
ALTER TABLE crm_workflow_runs ADD COLUMN wait_event VARCHAR(40) NULL;
ALTER TABLE crm_workflow_runs ADD COLUMN wait_step_id VARCHAR(40) NULL;
ALTER TABLE crm_workflow_runs ADD COLUMN wait_timeout_step VARCHAR(40) NULL;
ALTER TABLE crm_workflow_runs ADD COLUMN wait_result VARCHAR(12) NULL;
ALTER TABLE crm_workflow_runs ADD INDEX idx_crm_wf_runs_wait (workspace_id, project_id, status, wait_event, contact_id);
