-- resumable
-- GHL parity W4.7 (D-A3-100): a task can be linked to a company, as it already is to a contact, a deal and a job.
-- Additive and replay-safe: existing tasks keep NULL (no company), and nothing else is rewritten.
--   crm_tasks.company_id   the company the task is about; NULL = none. Set only when CRM_TASK_COMPANY=1.
ALTER TABLE crm_tasks ADD COLUMN company_id BIGINT NULL;
ALTER TABLE crm_tasks ADD INDEX idx_crm_tasks_company (workspace_id, company_id);
