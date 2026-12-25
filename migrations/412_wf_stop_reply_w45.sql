-- 412_wf_stop_reply_w45.sql (GHL parity W4.5: GHL-406 Stop on response, D-A3-016 run links). Additive only.
-- crm_messages.workflow_run_id: the workflow run that wrote an outbound message (NULL for every other message). Set for a workflow
-- whose settings have stop_on_response, and for every workflow run when CRM_WORKFLOW_RUN_LINKS is on (src/crm/workflow-w45.js).
-- workflow_step_seq: the run's step-log sequence number of the step that sent it (the log row's seq), so a link lands on that row.
ALTER TABLE crm_messages ADD COLUMN IF NOT EXISTS workflow_run_id BIGINT NULL;
ALTER TABLE crm_messages ADD COLUMN IF NOT EXISTS workflow_step_seq INT NULL;
ALTER TABLE crm_messages ADD INDEX IF NOT EXISTS idx_crm_messages_wf_run (workflow_run_id);
