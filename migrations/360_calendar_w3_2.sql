-- resumable
-- GoHighLevel parity W3.2 (calendar views, availability, services and rentals). Additive and replay-safe: new tables, and new columns with defaults; no existing row is rewritten.
-- One ADD COLUMN per statement (the runner skips a column or key that already exists). No CHARACTER SET / COLLATE. MySQL 8 and MariaDB 10.11.
--   crm_calendars.buffer_before_minutes    time held before an appointment; NULL = the same as the buffer after it (D-A2-088)
--   crm_calendars.schedule_id              the availability schedule the calendar hours came from (D-A2-022)
--   crm_calendar_members.schedule_id       the same, for one team member own hours (D-A2-022)
--   crm_service_staff.role_label/price_cents   a role badge shown on the person at booking, and that person own price for the service (D-A2-039)
--   crm_services.ask_location              the booker types the address where the service happens (D-A2-038)
--   crm_appointments.booker_address        that address
--   crm_appointments.price_custom/list_price_cents   a price set by hand on one appointment, and the price it replaced (D-A2-104)
--   crm_rental_listings.category_id/price_rules/deposit_cents/tax_bps/cancel_days   category, stacking price rules, refundable deposit, tax rate, self-cancel window (S-355, D-A2-093, D-A2-095, D-A2-040)
--   crm_rental_bookings.tax_cents/deposit_cents/cancel_secret/cancelled_at/cancelled_by   what a stay charged, the guest own cancel link, who cancelled and when
--   crm_calendar_date_hours                hours for one date or a date range, instead of or on top of the weekly hours (D-A2-021)
--   crm_availability_schedules             reusable weekly schedules attached to calendars and team members, edited in one place (D-A2-022)
--   crm_calendar_groups / _group_members   several calendars on one booking page with staff selection (F-057)
--   crm_calendar_access                    who may see or manage one calendar, and who sees only their own appointments (D-A2-032)
--   crm_calendar_prefs                     each person own display time zone, calendar view and list columns (D-A2-091, F-056, D-A2-103)
--   crm_appointment_lists                  saved appointment lists: filters, columns and sort (D-A2-103)
--   crm_rental_categories / _blocks        rental categories (S-355) and blocked dates on a listing (D-A2-096)
--   crm_rental_notices / _notice_log       booking, change and cancel messages for rentals, to the guest and to staff (D-A2-100)
ALTER TABLE crm_calendars ADD COLUMN buffer_before_minutes INT NULL;
ALTER TABLE crm_calendars ADD COLUMN schedule_id BIGINT NULL;
ALTER TABLE crm_calendar_members ADD COLUMN schedule_id BIGINT NULL;
ALTER TABLE crm_service_staff ADD COLUMN role_label VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_service_staff ADD COLUMN price_cents BIGINT NULL;
ALTER TABLE crm_services ADD COLUMN ask_location TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_appointments ADD COLUMN booker_address VARCHAR(300) NULL;
ALTER TABLE crm_appointments ADD COLUMN price_custom TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_appointments ADD COLUMN list_price_cents BIGINT NULL;
ALTER TABLE crm_rental_listings ADD COLUMN category_id BIGINT NULL;
ALTER TABLE crm_rental_listings ADD COLUMN price_rules TEXT NULL;
ALTER TABLE crm_rental_listings ADD COLUMN deposit_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_rental_listings ADD COLUMN tax_bps INT NOT NULL DEFAULT 0;
ALTER TABLE crm_rental_listings ADD COLUMN cancel_days INT NOT NULL DEFAULT 0;
ALTER TABLE crm_rental_bookings ADD COLUMN tax_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_rental_bookings ADD COLUMN deposit_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_rental_bookings ADD COLUMN cancel_secret CHAR(32) NULL;
ALTER TABLE crm_rental_bookings ADD COLUMN cancelled_at DATETIME(3) NULL;
ALTER TABLE crm_rental_bookings ADD COLUMN cancelled_by VARCHAR(8) NULL;

CREATE TABLE IF NOT EXISTS crm_calendar_date_hours (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  start_date VARCHAR(10) NOT NULL,
  end_date VARCHAR(10) NOT NULL,
  mode VARCHAR(8) NOT NULL DEFAULT 'replace',
  windows TEXT NOT NULL,
  note VARCHAR(160) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_date_hours (workspace_id, calendar_id, start_date, end_date)
);

CREATE TABLE IF NOT EXISTS crm_availability_schedules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  user_id INT NULL,
  windows TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_avail_schedule (workspace_id, project_id, name),
  INDEX idx_crm_avail_schedule_user (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_calendar_groups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  slug VARCHAR(60) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_calendar_group_slug (workspace_id, slug),
  INDEX idx_crm_calendar_groups (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_calendar_group_members (
  group_id BIGINT NOT NULL,
  calendar_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, calendar_id),
  INDEX idx_crm_group_members (workspace_id, calendar_id)
);

CREATE TABLE IF NOT EXISTS crm_calendar_access (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  can_view TINYINT NOT NULL DEFAULT 1,
  can_manage TINYINT NOT NULL DEFAULT 0,
  assigned_only TINYINT NOT NULL DEFAULT 0,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (calendar_id, user_id),
  INDEX idx_crm_calendar_access (workspace_id, project_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_calendar_prefs (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  display_tz VARCHAR(64) NOT NULL DEFAULT '',
  view_mode VARCHAR(8) NOT NULL DEFAULT 'week',
  view_filters TEXT NULL,
  list_columns VARCHAR(300) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_appointment_lists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NULL,
  name VARCHAR(80) NOT NULL,
  filters TEXT NOT NULL,
  columns VARCHAR(300) NOT NULL DEFAULT '',
  sort_key VARCHAR(20) NOT NULL DEFAULT 'when',
  sort_dir VARCHAR(4) NOT NULL DEFAULT 'asc',
  shared TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_appointment_lists (workspace_id, project_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_rental_categories (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_rental_category (workspace_id, project_id, name)
);

CREATE TABLE IF NOT EXISTS crm_rental_blocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  listing_id BIGINT NOT NULL,
  start_date VARCHAR(10) NOT NULL,
  end_date VARCHAR(10) NOT NULL,
  reason VARCHAR(160) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_rental_blocks (workspace_id, listing_id, start_date, end_date)
);

CREATE TABLE IF NOT EXISTS crm_rental_notices (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  audience VARCHAR(6) NOT NULL,
  channel VARCHAR(6) NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  subject VARCHAR(200) NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_rental_notice (workspace_id, project_id, kind, audience, channel)
);

CREATE TABLE IF NOT EXISTS crm_rental_notice_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  booking_id BIGINT NOT NULL,
  notice_id BIGINT NOT NULL,
  stamp VARCHAR(40) NOT NULL,
  outcome VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_rental_notice_log (booking_id, notice_id, stamp),
  INDEX idx_crm_rental_notice_log (workspace_id, booking_id)
);
