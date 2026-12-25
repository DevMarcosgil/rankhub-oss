-- resumable
-- GHL parity lane 4 (2026-10-19): calendar types that do something, and booking rules. Additive and replay-safe: one
-- ADD COLUMN per statement (the runner skips a column that already exists) and CREATE TABLE IF NOT EXISTS. No data
-- statements. No CHARACTER SET / COLLATE (test/schema.collation.test.js). MySQL 8 and MariaDB 10.11.
--   crm_calendars.max_advance_days  furthest ahead a visitor may book (0 = the old one-year limit)
--   crm_calendars.range_start/_end  optional first and last bookable date (YYYY-MM-DD, the calendar's own zone)
--   crm_calendars.capacity          class calendars: seats per session
--   crm_calendars.rr_mode           round robin: least_recent | equal
--   crm_calendars.recurrence_max    most occurrences a visitor may book in one series (0 = staff only)
--   crm_calendars.questions         custom booking questions, JSON
--   crm_calendar_members            the team of a round-robin or collective calendar; availability NULL = the calendar's hours
ALTER TABLE crm_calendars ADD COLUMN max_advance_days INT NOT NULL DEFAULT 0;
ALTER TABLE crm_calendars ADD COLUMN range_start VARCHAR(10) NULL;
ALTER TABLE crm_calendars ADD COLUMN range_end VARCHAR(10) NULL;
ALTER TABLE crm_calendars ADD COLUMN capacity INT NOT NULL DEFAULT 1;
ALTER TABLE crm_calendars ADD COLUMN rr_mode VARCHAR(12) NOT NULL DEFAULT 'least_recent';
ALTER TABLE crm_calendars ADD COLUMN recurrence_max INT NOT NULL DEFAULT 0;
ALTER TABLE crm_calendars ADD COLUMN questions TEXT NULL;
CREATE TABLE IF NOT EXISTS crm_calendar_members (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  availability TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_calendar_member (calendar_id, user_id),
  INDEX idx_crm_calendar_members (workspace_id, project_id, calendar_id)
);
