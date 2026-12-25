-- 211_pm_job_links.sql (realty field RF1, 2026-10-08): a Field job on a property and unit, and the work-order columns the
-- maintenance flow writes from RF2 on. Spec: Data model "211_pm_job_links" (field_jobs is migrations/079_field_jobs.sql:5,
-- field_work_orders is migrations/122_r11_money_workorders.sql:51-71 and has no price, unit or priority column today).
-- resumable
-- field_jobs.property_id / unit_id       NULL = not on a property (every job made before RF1)
-- field_work_orders.unit_id              NULL = the whole property or no property
-- field_work_orders.priority             emergency | urgent | routine (RF2 writes it)
-- field_work_orders.nte_cents            not-to-exceed price, NULL = none (RF2)
-- field_work_orders.approval             none | pending | approved | declined (RF3)
-- field_work_orders.chargeback           1 = bill the tenant once leases exist (RF2 stores it, RF5 charges it)
-- One ADD per statement: the runner skips a column or index already there, so a replay is safe
ALTER TABLE field_jobs ADD COLUMN property_id BIGINT NULL;
ALTER TABLE field_jobs ADD COLUMN unit_id BIGINT NULL;
ALTER TABLE field_jobs ADD INDEX idx_field_jobs_property (project_id, property_id);
ALTER TABLE field_work_orders ADD COLUMN unit_id BIGINT NULL;
ALTER TABLE field_work_orders ADD COLUMN priority VARCHAR(10) NOT NULL DEFAULT 'routine';
ALTER TABLE field_work_orders ADD COLUMN nte_cents BIGINT NULL;
ALTER TABLE field_work_orders ADD COLUMN approval VARCHAR(10) NOT NULL DEFAULT 'none';
ALTER TABLE field_work_orders ADD COLUMN chargeback TINYINT NOT NULL DEFAULT 0;
