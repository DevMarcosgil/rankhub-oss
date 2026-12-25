-- Lane I (2026-10-30): company profile, workspace preferences, team roles and seats, catalog views and import, notification channels.
--   workspace_profile      one row per workspace: legal and trade names, contact, licence, address, social links, units,
--                          currency, "job costing for managers only", team seat cap, catalog defaults, default job folders.
--   user_profiles          per member: phone, job title, short bio, photo link.
--   share_defaults         per workspace and trigger: default recipient emails (a sender may read them; nothing is sent here).
--   catalog_view_prefs     per member: catalog columns shown, in order.
--   email_change_requests  one pending change of sign-in email per person: a six-digit code (hash only) sent to the NEW address.
--   field_roles.color/description, field_catalog.public_id (uuid for CSV round trips) and sort_order (manual order).
--   crm_notification_prefs.sms  the Text choice per kind (stored; delivery needs a texting provider, see PENDING-MARCOS).
-- Replay-safe: CREATE IF NOT EXISTS, one ADD COLUMN per statement, guarded UPDATE. No CHARACTER SET / COLLATE.
CREATE TABLE IF NOT EXISTS workspace_profile (
  workspace_id INT NOT NULL PRIMARY KEY,
  legal_name VARCHAR(160) NULL,
  trade_name VARCHAR(160) NULL,
  phone VARCHAR(40) NULL,
  email VARCHAR(191) NULL,
  website VARCHAR(300) NULL,
  description VARCHAR(250) NULL,
  license_number VARCHAR(80) NULL,
  address_line VARCHAR(200) NULL,
  city VARCHAR(100) NULL,
  state VARCHAR(60) NULL,
  postal_code VARCHAR(20) NULL,
  country VARCHAR(2) NOT NULL DEFAULT 'US',
  facebook_url VARCHAR(300) NULL,
  instagram_url VARCHAR(300) NULL,
  x_url VARCHAR(300) NULL,
  linkedin_url VARCHAR(300) NULL,
  units VARCHAR(8) NOT NULL DEFAULT 'imperial',
  currency VARCHAR(3) NOT NULL DEFAULT 'USD',
  limit_costing_to_managers TINYINT(1) NOT NULL DEFAULT 0,
  team_seat_cap INT NULL,
  catalog_default_waste_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
  catalog_default_tax_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
  default_job_folders JSON NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS user_profiles (
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  phone VARCHAR(40) NULL,
  job_title VARCHAR(80) NULL,
  bio VARCHAR(500) NULL,
  photo_url VARCHAR(500) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE TABLE IF NOT EXISTS share_defaults (
  workspace_id INT NOT NULL,
  trigger_key VARCHAR(40) NOT NULL,
  emails JSON NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, trigger_key)
);
CREATE TABLE IF NOT EXISTS catalog_view_prefs (
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  columns JSON NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
);
ALTER TABLE field_roles ADD COLUMN color VARCHAR(16) NULL;
ALTER TABLE field_roles ADD COLUMN description VARCHAR(255) NULL;
ALTER TABLE field_catalog ADD COLUMN public_id CHAR(36) NULL;
ALTER TABLE field_catalog ADD COLUMN sort_order INT NOT NULL DEFAULT 0;
UPDATE field_catalog SET public_id = UUID() WHERE public_id IS NULL;
ALTER TABLE field_catalog ADD UNIQUE KEY uq_field_catalog_public (public_id);
ALTER TABLE crm_notification_prefs ADD COLUMN sms TINYINT(1) NULL;
CREATE TABLE IF NOT EXISTS email_change_requests (
  user_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  new_email VARCHAR(191) NOT NULL,
  code_hash CHAR(64) NOT NULL,
  attempts INT NOT NULL DEFAULT 0,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
