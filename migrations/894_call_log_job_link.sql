-- Wave F1 / B18 (2026-12-18): a logged call can be linked to a job. Before this, crm_call_logs
-- carried contact + opportunity only, so a call about a specific job could not be tied to it.
--   crm_call_logs.job_id  a field_jobs row of the same workspace/project (the job the call was
--                         about). NULL = not linked to a job. Writers validate the job belongs
--                         to the call's contact before storing the link.
-- Number: 894, next free after 893_crm_task_links on the production lineage.
ALTER TABLE crm_call_logs ADD COLUMN job_id BIGINT NULL;
CREATE INDEX idx_crm_call_logs_job ON crm_call_logs (workspace_id, job_id);
