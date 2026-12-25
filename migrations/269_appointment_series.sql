-- resumable
-- GHL parity lane 4 (2026-10-19): recurring appointments, class seats, team attendees and booking answers.
-- Additive and replay-safe (one ADD COLUMN / ADD INDEX per statement, CREATE TABLE IF NOT EXISTS). No data statements.
-- No CHARACTER SET / COLLATE. MySQL 8 and MariaDB 10.11.
--   crm_appointments.series_id / series_index  the series an occurrence belongs to, and its position (1 = first)
--   crm_appointments.seats                     class calendars: seats this booking holds
--   crm_appointments.answers                   the visitor's answers to the calendar's questions, JSON
--   crm_appointment_series                     one row per recurring booking
--   crm_appointment_attendees                  the team members an appointment uses (round robin: one; collective: all)
ALTER TABLE crm_appointments ADD COLUMN series_id BIGINT NULL;
ALTER TABLE crm_appointments ADD COLUMN series_index INT NULL;
ALTER TABLE crm_appointments ADD COLUMN seats INT NOT NULL DEFAULT 1;
ALTER TABLE crm_appointments ADD COLUMN answers TEXT NULL;
ALTER TABLE crm_appointments ADD INDEX idx_crm_appts_series (workspace_id, series_id, start_ms);
CREATE TABLE IF NOT EXISTS crm_appointment_series (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  freq VARCHAR(8) NOT NULL,
  interval_n INT NOT NULL DEFAULT 1,
  occurrences INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_series (workspace_id, project_id, calendar_id)
);
CREATE TABLE IF NOT EXISTS crm_appointment_attendees (
  appointment_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  workspace_id INT NOT NULL,
  PRIMARY KEY (appointment_id, user_id),
  INDEX idx_crm_attendee_user (workspace_id, user_id)
);
