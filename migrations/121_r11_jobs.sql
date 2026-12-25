-- resumable
-- 121_r11_jobs.sql (r11 track A: jobs, 2026-10-05). One ADD COLUMN per statement (the runner skips a column that
-- already exists) and CREATE TABLE IF NOT EXISTS, so a replay after a crash is safe. MariaDB 10.11 and MySQL 8.
--   BUG-024: a time entry can be edited (missed punch); edited_by / edited_at say who and when (the Job Log line keeps
--            old and new). A week can be approved: an approved week is locked (no add, edit or remove inside it)
--            until it is reopened. One row per project and Monday (Eastern week start, src/field/store.js weekOf).
--   BUG-025: a bill on a job (field_ap) can be marked paid: paid_at (the date paid) and paid_cents (how much). Both
--            NULL = unpaid. The Roofing Books sheet sync never reads these two columns.
--   BUG-056: geocode_precision on field_jobs: 'rooftop' / 'range' (Google ROOFTOP / RANGE_INTERPOLATED, Nominatim a
--            house or building), 'approximate' (a street, town or postcode centre: stored, never pinned) or 'manual'
--            (BQ-31: the pin was dropped by hand or from the phone's location). NULL = never geocoded under this rule.
ALTER TABLE field_time_entries ADD COLUMN edited_by INT NULL;
ALTER TABLE field_time_entries ADD COLUMN edited_at DATETIME(3) NULL;
CREATE TABLE IF NOT EXISTS field_time_week_approvals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  week_start DATE NOT NULL,
  approved_by INT NULL,
  approved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  note VARCHAR(500) NOT NULL DEFAULT '',
  UNIQUE KEY uq_field_time_week (project_id, week_start),
  INDEX idx_field_time_week_ws (workspace_id, project_id)
);
ALTER TABLE field_ap ADD COLUMN paid_at DATE NULL;
ALTER TABLE field_ap ADD COLUMN paid_cents INT NULL;
ALTER TABLE field_jobs ADD COLUMN geocode_precision VARCHAR(16) NULL;
