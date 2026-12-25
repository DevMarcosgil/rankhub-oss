-- resumable
-- Lane E (2026-11-13, D-A3-063): a task made by a company or custom-record workflow may have no contact to hold it. Relaxes
-- crm_tasks.contact_id to allow NULL; every existing row keeps its contact. Only written when CRM_WORKFLOW_COMPANY_TASKS=1.
ALTER TABLE crm_tasks MODIFY COLUMN contact_id BIGINT NULL;
