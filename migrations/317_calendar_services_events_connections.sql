-- resumable
-- Calendars, the rest (GHL parity wave 2, lane 18, 2026-10-19). Additive and replay-safe: one ADD COLUMN per statement (the
-- runner skips a column that already exists) and CREATE TABLE IF NOT EXISTS. No data statements. No CHARACTER SET /
-- COLLATE (test/schema.collation.test.js). MySQL 8 and MariaDB 10.11.
--   crm_calendars.max_guests          guests a booker may add (0 = none)
--   crm_calendars.meeting_provider    none | custom (a fixed link) | zoom (a link made per booking, needs Zoom keys)
--   crm_appointments.*                the service, add-ons, location and event a booking is for, its guests and video link
--   crm_services / _staff / _addons   the service menu of a service calendar, who can do each service, what can be added
--   crm_resources / _service_resources / crm_appointment_resources   rooms and equipment a service holds, and the holds
--   crm_calendar_events               the fixed-date events of an event calendar (seats per event)
--   crm_calendar_connections          a person's Outlook or iCloud calendar (credentials sealed); crm_external_busy is what
--                                     it says is busy, crm_external_events the events written back for our bookings
--   crm_rental_listings / _bookings   nightly rentals: listing, fees, and stays that never overlap
ALTER TABLE crm_calendars ADD COLUMN max_guests INT NOT NULL DEFAULT 0;
ALTER TABLE crm_calendars ADD COLUMN meeting_provider VARCHAR(12) NOT NULL DEFAULT 'none';
ALTER TABLE crm_calendars ADD COLUMN meeting_url VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE crm_appointments ADD COLUMN service_id BIGINT NULL;
ALTER TABLE crm_appointments ADD COLUMN addon_ids VARCHAR(120) NULL;
ALTER TABLE crm_appointments ADD COLUMN location_id BIGINT NULL;
ALTER TABLE crm_appointments ADD COLUMN event_id BIGINT NULL;
ALTER TABLE crm_appointments ADD COLUMN guests TEXT NULL;
ALTER TABLE crm_appointments ADD COLUMN meeting_url VARCHAR(500) NULL;
ALTER TABLE crm_appointments ADD COLUMN meeting_status VARCHAR(12) NOT NULL DEFAULT '';
ALTER TABLE crm_appointments ADD COLUMN price_cents BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_locations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  address VARCHAR(300) NOT NULL DEFAULT '',
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_locations (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_services (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  location_id BIGINT NULL,
  name VARCHAR(120) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  category VARCHAR(60) NOT NULL DEFAULT '',
  duration_minutes INT NOT NULL DEFAULT 30,
  buffer_minutes INT NOT NULL DEFAULT 0,
  price_cents BIGINT NULL,
  position INT NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_services (workspace_id, project_id, calendar_id, active, position)
);

CREATE TABLE IF NOT EXISTS crm_service_staff (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  service_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  PRIMARY KEY (service_id, user_id),
  INDEX idx_crm_service_staff (workspace_id, project_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_service_addons (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  minutes INT NOT NULL DEFAULT 0,
  price_cents BIGINT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_service_addons (workspace_id, project_id, calendar_id, active)
);

CREATE TABLE IF NOT EXISTS crm_resources (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  name VARCHAR(120) NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_resources (workspace_id, project_id, active)
);

CREATE TABLE IF NOT EXISTS crm_service_resources (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  service_id BIGINT NOT NULL,
  resource_id BIGINT NOT NULL,
  qty INT NOT NULL DEFAULT 1,
  PRIMARY KEY (service_id, resource_id),
  INDEX idx_crm_service_resources (workspace_id, project_id, resource_id)
);

CREATE TABLE IF NOT EXISTS crm_appointment_resources (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  appointment_id BIGINT NOT NULL,
  resource_id BIGINT NOT NULL,
  qty INT NOT NULL DEFAULT 1,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  INDEX idx_crm_appt_resources (workspace_id, project_id, resource_id, start_ms, end_ms),
  INDEX idx_crm_appt_resources_appt (appointment_id)
);

CREATE TABLE IF NOT EXISTS crm_calendar_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  location VARCHAR(200) NOT NULL DEFAULT '',
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  capacity INT NOT NULL DEFAULT 20,
  cancelled_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_calendar_events (workspace_id, project_id, calendar_id, start_ms)
);

CREATE TABLE IF NOT EXISTS crm_calendar_connections (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  provider VARCHAR(12) NOT NULL,
  account_label VARCHAR(190) NOT NULL DEFAULT '',
  secret TEXT NOT NULL,
  calendar_ref VARCHAR(300) NOT NULL DEFAULT '',
  write_back TINYINT(1) NOT NULL DEFAULT 1,
  status VARCHAR(12) NOT NULL DEFAULT 'active',
  last_sync_at DATETIME NULL,
  last_error VARCHAR(300) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_calendar_connection (project_id, user_id, provider),
  INDEX idx_crm_calendar_connections (workspace_id, project_id, status)
);

CREATE TABLE IF NOT EXISTS crm_external_busy (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  connection_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  uid VARCHAR(190) NOT NULL,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  UNIQUE KEY uq_crm_external_busy (connection_id, uid),
  INDEX idx_crm_external_busy (workspace_id, project_id, user_id, start_ms, end_ms)
);

CREATE TABLE IF NOT EXISTS crm_external_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  connection_id BIGINT NOT NULL,
  appointment_id BIGINT NOT NULL,
  external_id VARCHAR(300) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_external_event (connection_id, appointment_id),
  INDEX idx_crm_external_events (workspace_id, project_id, appointment_id)
);

CREATE TABLE IF NOT EXISTS crm_rental_listings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  name VARCHAR(120) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  nightly_cents BIGINT NOT NULL DEFAULT 0,
  min_nights INT NOT NULL DEFAULT 1,
  max_nights INT NOT NULL DEFAULT 0,
  max_guests INT NOT NULL DEFAULT 2,
  fees TEXT NULL,
  addons TEXT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_rental_token (token),
  INDEX idx_crm_rental_listings (workspace_id, project_id, active)
);

CREATE TABLE IF NOT EXISTS crm_rental_bookings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  listing_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  start_date VARCHAR(10) NOT NULL,
  end_date VARCHAR(10) NOT NULL,
  guests INT NOT NULL DEFAULT 1,
  addon_ids VARCHAR(120) NULL,
  price_lines TEXT NOT NULL,
  total_cents BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(12) NOT NULL DEFAULT 'confirmed',
  source VARCHAR(12) NOT NULL DEFAULT 'manual',
  notes VARCHAR(1000) NOT NULL DEFAULT '',
  request_key CHAR(36) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_rental_booking_key (listing_id, request_key),
  INDEX idx_crm_rental_bookings (workspace_id, project_id, listing_id, status, start_date, end_date)
);
