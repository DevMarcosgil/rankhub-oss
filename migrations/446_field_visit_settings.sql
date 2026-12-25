-- resumable
-- GHL parity lane B (D-A2-136): an arrival window and visit statuses for job appointments (a job's calendar appointment is its visit).
-- Additive: two new tables, nothing existing is touched. Read and written only while CRM_FIELD_VISITS=1.
--   field_visit_settings  one row per project: the arrival window in minutes from the visit's start (0 = none shown) and the visit
--                         statuses the team uses, as JSON [{key, label, notify}] (notify = alert the assigned person and the managers).
--   field_visit_status    the current status of one visit (crm_appointments.id), who set it and when. Each change is also written to
--                         the job's Job Log, so the history lives there.
CREATE TABLE IF NOT EXISTS field_visit_settings (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  arrival_window_minutes INT NOT NULL DEFAULT 0,
  statuses TEXT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS field_visit_status (
  appointment_id BIGINT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  status_key VARCHAR(40) NOT NULL,
  changed_by INT NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_visit_status_project (workspace_id, project_id)
);
