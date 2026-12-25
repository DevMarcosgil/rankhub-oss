-- 593: per-work-order SLA stamps for PM maintenance work orders (surgical extensions spec, extension 2).
-- field_work_orders gains the priority target hours copied from pm_settings at creation, the due instant
-- (created_at + target) and the breach stamp the wo_sla_breached time trigger sets when it raises the breach.
-- Plain ADD COLUMN per statement (house precedent mig 324); migrations are filename-tracked and run once.
-- No expiry-kind DDL here: field_documents.doc_type is VARCHAR(24) (mig 219) and already takes the new
-- 'owner_insurance' / 'warranty' values from src/pm/documents.js. No vendor columns: Books owns vendor COI/W-9.
ALTER TABLE field_work_orders ADD COLUMN sla_target_hours SMALLINT UNSIGNED NULL;
ALTER TABLE field_work_orders ADD COLUMN sla_due_at DATETIME(3) NULL;
ALTER TABLE field_work_orders ADD COLUMN sla_breached_at DATETIME(3) NULL;
ALTER TABLE field_work_orders ADD INDEX idx_fwo_sla_due (workspace_id, project_id, status, sla_due_at);
