-- 215_pm_maintenance.sql (realty field RF2, 2026-10-10): maintenance requests and the per-project maintenance settings.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md (Data model "215_pm_maintenance",
-- routes 6, 7 and 21, Flow 1, Decision 12). Submissions are crm_submissions (migrations/051_crm.sql:100), work orders
-- field_work_orders (migrations/122_r11_money_workorders.sql:51-71, priced and prioritised by migration 211).
-- resumable
-- pm_requests.unit_id / property_id   NULL = not placed yet (the form was opened without a unit link). Staff place it
-- pm_requests.lease_id                0 = none (leases arrive with RF5)
-- pm_requests.contact_id              the crm_contacts row the form matched or made, NULL = typed by staff for nobody
-- pm_requests.category                a key of data/trades.json, empty = not sorted yet
-- pm_requests.priority                emergency | urgent | routine
-- pm_requests.status                  new | triaged | scheduled | waiting_owner | done | closed (waiting_owner from RF3)
-- pm_requests.status_changed_at       when the status last changed, for "days in status" (src/field/boards.js daysInStatus)
-- pm_requests.submission_id           crm_submissions.id, NULL = typed by staff
-- pm_requests.job_id / work_order_id  the property's standing Maintenance job and this request's work order, NULL = none
-- pm_settings                         one row per project. intake_form_id = the seeded request form (crm_forms.id, 0 = not
--                                     set up). target_*_hours = the response target per priority, NULL = blank = no alert
--                                     (Decision 12). Not in the spec's column list: the spec names the seeded form and the
--                                     typed targets and no place to keep them
-- No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS pm_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  unit_id BIGINT NULL,
  property_id BIGINT NULL,
  lease_id BIGINT NOT NULL DEFAULT 0,
  contact_id BIGINT NULL,
  category VARCHAR(40) NOT NULL DEFAULT '',
  priority VARCHAR(10) NOT NULL DEFAULT 'routine',
  description TEXT NOT NULL,
  availability VARCHAR(300) NOT NULL DEFAULT '',
  entry_ok TINYINT NOT NULL DEFAULT 0,
  pets VARCHAR(120) NOT NULL DEFAULT '',
  submission_id BIGINT NULL,
  job_id BIGINT NULL,
  work_order_id BIGINT NULL,
  status VARCHAR(14) NOT NULL DEFAULT 'new',
  status_note VARCHAR(500) NOT NULL DEFAULT '',
  status_changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  triaged_by INT NULL,
  triaged_at DATETIME(3) NULL,
  created_by INT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_pm_requests_scope (workspace_id, project_id, status),
  INDEX idx_pm_requests_property (project_id, property_id),
  INDEX idx_pm_requests_unit (unit_id),
  INDEX idx_pm_requests_wo (work_order_id),
  INDEX idx_pm_requests_submission (submission_id)
);
CREATE TABLE IF NOT EXISTS pm_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  intake_form_id BIGINT NOT NULL DEFAULT 0,
  target_emergency_hours INT NULL,
  target_urgent_hours INT NULL,
  target_routine_hours INT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_settings_project (project_id),
  INDEX idx_pm_settings_form (intake_form_id)
);
