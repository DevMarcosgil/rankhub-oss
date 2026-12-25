-- GHL lane batch B2 (2026-10-02): calendars, blocked time and appointments (ported from the ghl-clone starter's
-- 003-calendar.sql). Times are UTC epoch milliseconds (BIGINT) so no server or session time zone can shift a booking.
-- Every row carries workspace_id + project_id. MariaDB 10.11 compatible: no generated columns, no CASE/IN in DDL,
-- no functional indexes.
CREATE TABLE IF NOT EXISTS crm_calendars (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  name VARCHAR(160) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  calendar_type VARCHAR(16) NOT NULL DEFAULT 'personal',
  timezone VARCHAR(100) NOT NULL,
  availability TEXT NOT NULL,
  duration_minutes INT NOT NULL DEFAULT 30,
  buffer_minutes INT NOT NULL DEFAULT 0,
  lead_minutes INT NOT NULL DEFAULT 60,
  slot_interval_minutes INT NOT NULL DEFAULT 15,
  max_per_day INT NOT NULL DEFAULT 0,
  owner_user_id INT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  booking_secret CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_calendar_token (token),
  INDEX idx_crm_calendars (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS crm_calendar_blocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  reason VARCHAR(160) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_blocks (workspace_id, calendar_id, start_ms, end_ms)
);

-- status: confirmed | showed | noshow | cancelled. reserved_* include the calendar buffer on both sides.
CREATE TABLE IF NOT EXISTS crm_appointments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL DEFAULT '',
  notes VARCHAR(2000) NOT NULL DEFAULT '',
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  reserved_start_ms BIGINT NOT NULL,
  reserved_end_ms BIGINT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'confirmed',
  source VARCHAR(12) NOT NULL DEFAULT 'manual',
  request_key CHAR(36) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  manage_hash CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_appt_request (calendar_id, request_key),
  INDEX idx_crm_appts_time (workspace_id, calendar_id, status, reserved_start_ms, reserved_end_ms),
  INDEX idx_crm_appts_project (workspace_id, project_id, start_ms),
  INDEX idx_crm_appts_contact (workspace_id, contact_id)
);
