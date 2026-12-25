-- resumable
-- Roofr parity lane L4 (RC-G, RX-w1-47/48/49): events typed on the Jobs calendar. Additive: one new table, nothing existing is touched.
--   type          one of the 13 event types (src/field/calendar-events.js); all_day stores dates at 00:00 UTC, a timed event stores the instant
--   repeat_rule   none, daily, weekdays, weekly, monthly or yearly; a repeating event is one row expanded when the calendar is read
--   invitees      JSON {users:[ids], emails:[...]}; recorded only, nothing is sent
CREATE TABLE IF NOT EXISTS field_calendar_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  created_by INT NULL,
  type VARCHAR(24) NOT NULL,
  title VARCHAR(160) NOT NULL,
  description TEXT NULL,
  location VARCHAR(255) NOT NULL DEFAULT '',
  job_id BIGINT NULL,
  all_day TINYINT(1) NOT NULL DEFAULT 0,
  start_at DATETIME(3) NOT NULL,
  end_at DATETIME(3) NULL,
  tz VARCHAR(40) NOT NULL DEFAULT 'America/New_York',
  repeat_rule VARCHAR(10) NOT NULL DEFAULT 'none',
  repeat_until DATE NULL,
  invitees TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_cal_events_range (workspace_id, project_id, start_at),
  INDEX idx_field_cal_events_job (workspace_id, project_id, job_id)
);
