-- 227_pm_inspections.sql (realty field RF4, 2026-10-11): inspections of a unit.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md, Data model row "217_pm_inspections"
-- (217 is taken on main by 217_pm_approval_consent.sql, so the table ships as 227), Flow 4, route 9. The checklist is a
-- field_checklists row (migrations/088_field_checklists.sql) on the unit's standing Inspection job (field_jobs with
-- type 'Inspection' and property_id, unit_id from 211). The report is a field_documents row (094) with customer access.
-- resumable
-- pm_inspections.kind                 move_in | move_out | periodic | pre_listing | final_walkthrough | rent_ready
-- pm_inspections.status               scheduled | done | signed (RF4 writes scheduled and done)
-- pm_inspections.lease_id             the lease, 0 = none (leases arrive with RF5)
-- pm_inspections.compare_to_id        the move-in a move-out is compared with, 0 = none
-- pm_inspections.report_document_id   the report PDF, NULL = not made yet
-- pm_inspections.performed_on         the day it is scheduled for, then the day it was done
-- No UNIQUE key: a unit has many inspections. No CHARACTER SET or COLLATE here (test/schema.collation.test.js)
CREATE TABLE IF NOT EXISTS pm_inspections (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  unit_id BIGINT NOT NULL,
  property_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL DEFAULT 0,
  kind VARCHAR(20) NOT NULL,
  job_id BIGINT NOT NULL,
  checklist_id BIGINT NOT NULL,
  compare_to_id BIGINT NOT NULL DEFAULT 0,
  report_document_id BIGINT NULL,
  performed_on DATE NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'scheduled',
  created_by INT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_pm_inspections_scope (workspace_id, project_id, status),
  INDEX idx_pm_inspections_unit (project_id, unit_id, kind),
  INDEX idx_pm_inspections_property (project_id, property_id),
  INDEX idx_pm_inspections_checklist (checklist_id)
);
