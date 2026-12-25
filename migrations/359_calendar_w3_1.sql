-- resumable
-- GoHighLevel parity W3.1 (calendars and booking). Additive and replay-safe: new tables, and new columns with defaults; no existing row is rewritten.
-- One ADD COLUMN per statement (the runner skips a column or key that already exists). No CHARACTER SET / COLLATE. MySQL 8 and MariaDB 10.11.
--   crm_calendars.deleted_at          soft delete: a deleted calendar leaves every list and its public page, and Restore brings it back (D-A2-087)
--   crm_calendars.slug                the owner's readable booking address /book/<workspace key>/<slug>, unique per workspace (D-A2-090)
--   crm_calendars.layout / widget_color / button_text / widget_order   how the public page looks and what comes first (GHL-064, D-A2-092)
--   crm_calendars.show_tz_picker      let the visitor see times in their own time zone, or fix the business zone (D-A2-034)
--   crm_calendars.look_busy_pct       hide this share of open times on the public page so the calendar looks booked (D-A2-023)
--   crm_calendars.count_open_days     the booking window counts only days with opening hours (D-A2-024)
--   crm_calendars.show_seats          show seats left on each class time (D-A2-089)
--   crm_calendars.durations           lengths a booker may choose from, comma separated minutes (D-A2-084)
--   crm_calendars.meeting_locations   phone, in person, Zoom or own link: the booker picks one (D-A2-085)
--   crm_calendars.consent_text        a required consent line; the answer is stored with its time (D-A2-086)
--   crm_calendars.change_cutoff_hours no cancel or reschedule from the public link inside this many hours (GHL-067)
--   crm_calendars.embed_origins       the sites that may frame the booking page; empty = nobody (D-A2-033)
--   crm_calendars.form_id             a CRM form shown on the booking page; its submission hangs off the appointment (D-A2-029)
--   crm_appointments.*                the picked location, the consent time and the form submission of a booking
--   crm_booking_keys                  one random public key per workspace for custom booking addresses
--   crm_calendar_settings             workspace-level calendar settings per project (F-219)
--   crm_calendar_notifications        per-calendar confirmation, reschedule, cancel and reminder messages by channel (GHL-066, D-A2-041)
--   crm_calendar_notice_log           which message went for which booking and start time, so nothing is sent twice
--   crm_appointment_notes             notes on an appointment (D-A2-030)
--   crm_booking_consents              who ticked which consent text, and when
ALTER TABLE crm_calendars ADD COLUMN deleted_at DATETIME NULL;
ALTER TABLE crm_calendars ADD COLUMN slug VARCHAR(60) NULL;
ALTER TABLE crm_calendars ADD COLUMN layout VARCHAR(10) NOT NULL DEFAULT 'standard';
ALTER TABLE crm_calendars ADD COLUMN widget_color VARCHAR(7) NOT NULL DEFAULT '';
ALTER TABLE crm_calendars ADD COLUMN button_text VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_calendars ADD COLUMN widget_order VARCHAR(10) NOT NULL DEFAULT 'date_first';
ALTER TABLE crm_calendars ADD COLUMN show_tz_picker TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_calendars ADD COLUMN look_busy_pct INT NOT NULL DEFAULT 0;
ALTER TABLE crm_calendars ADD COLUMN count_open_days TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_calendars ADD COLUMN show_seats TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_calendars ADD COLUMN durations VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE crm_calendars ADD COLUMN meeting_locations TEXT NULL;
ALTER TABLE crm_calendars ADD COLUMN consent_text VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE crm_calendars ADD COLUMN change_cutoff_hours INT NOT NULL DEFAULT 0;
ALTER TABLE crm_calendars ADD COLUMN embed_origins VARCHAR(1000) NOT NULL DEFAULT '';
ALTER TABLE crm_calendars ADD COLUMN form_id BIGINT NULL;
CREATE UNIQUE INDEX uq_crm_calendar_slug ON crm_calendars (workspace_id, slug);

ALTER TABLE crm_appointments ADD COLUMN meeting_choice VARCHAR(600) NULL;
ALTER TABLE crm_appointments ADD COLUMN consent_at DATETIME(3) NULL;
ALTER TABLE crm_appointments ADD COLUMN form_submission_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_booking_keys (
  workspace_id INT NOT NULL PRIMARY KEY,
  public_key CHAR(16) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_booking_key (public_key)
);

CREATE TABLE IF NOT EXISTS crm_calendar_settings (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  primary_calendar_id BIGINT NULL,
  allow_contact_creation TINYINT NOT NULL DEFAULT 1,
  raise_triggers TINYINT NOT NULL DEFAULT 1,
  check_conflicts TINYINT NOT NULL DEFAULT 0,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_calendar_notifications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  channel VARCHAR(10) NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  offset_minutes INT NOT NULL DEFAULT 0,
  subject VARCHAR(200) NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  wa_template VARCHAR(100) NOT NULL DEFAULT '',
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_calendar_notice (calendar_id, kind, channel, offset_minutes),
  INDEX idx_crm_calendar_notice (workspace_id, project_id, calendar_id)
);

CREATE TABLE IF NOT EXISTS crm_calendar_notice_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  appointment_id BIGINT NOT NULL,
  notification_id BIGINT NOT NULL,
  start_ms BIGINT NOT NULL,
  outcome VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_calendar_notice_log (appointment_id, notification_id, start_ms),
  INDEX idx_crm_calendar_notice_log (workspace_id, appointment_id)
);

CREATE TABLE IF NOT EXISTS crm_appointment_notes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  appointment_id BIGINT NOT NULL,
  author_id INT NULL,
  source VARCHAR(12) NOT NULL DEFAULT 'person',
  body VARCHAR(2000) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_appointment_notes (workspace_id, appointment_id, id)
);

CREATE TABLE IF NOT EXISTS crm_booking_consents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  appointment_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  consent_text VARCHAR(500) NOT NULL,
  given_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_booking_consent (appointment_id),
  INDEX idx_crm_booking_consents (workspace_id, contact_id)
);
