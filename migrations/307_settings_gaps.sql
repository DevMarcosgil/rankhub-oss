-- resumable
-- 307_settings_gaps.sql (GHL parity wave 2, lane 15). Settings: lead scoring, external tracking script, WhatsApp settings;
-- Launchpad: guided videos; Mobile: white-label app build requests. Additive only; no ENGINE / CHARSET / COLLATE; one ADD
-- COLUMN per statement and CREATE TABLE IF NOT EXISTS, so a replay after a crash is safe.
--
-- crm_contacts.lead_score: the sum of the project's enabled scoring rules for that contact, recalculated on demand
--   (src/crm/scoring.js). 0 until a rule exists.
-- crm_scoring_rules: kind = tag | source | field | stage | has_email | has_phone | has_company | appointment | won.
--   match_key is the custom field key for kind field; match_value is what to match (tag name, source, field value, stage name).
--   points may be negative.
-- crm_ext_tracking: one row per project. token is the public key of the script (/x/t/<token>.js). allowed_origins is a
--   comma list of host names that may report (empty = any site). A visitor's page view and a form submitted on the owner's
--   own website are recorded as crm_ext_events; a form with an email or phone may create a contact (source external_form).
-- crm_ext_events.payload: the form fields that were sent, minus anything that looks like a password, card or ID number.
-- crm_whatsapp_settings / crm_whatsapp_templates: what the business has set up with WhatsApp. RankHub holds no WhatsApp
--   credential, so sending stays off (provider_status not_connected) until a provider is connected in the phone lane.
-- launchpad_videos: tutorial videos an owner attaches to a Launchpad step. url is https, a direct video file or a YouTube /
--   Vimeo address (validated in code). Nothing is seeded.
-- app_build_requests: an agency asks for its own branded mobile app. A build needs Apple / Google developer accounts and a
--   build service, so a request stays 'requested' until the platform operator picks it up. Nothing is built by this table.
ALTER TABLE crm_contacts ADD COLUMN lead_score INT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS crm_scoring_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  match_key VARCHAR(40) NOT NULL DEFAULT '',
  match_value VARCHAR(120) NOT NULL DEFAULT '',
  points INT NOT NULL DEFAULT 0,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_scoring_rules (workspace_id, project_id, enabled)
);
CREATE TABLE IF NOT EXISTS crm_ext_tracking (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  allowed_origins TEXT NOT NULL,
  create_contacts TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_ext_tracking_token (token),
  INDEX idx_crm_ext_tracking_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS crm_ext_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  page_url VARCHAR(255) NOT NULL DEFAULT '',
  referrer VARCHAR(255) NOT NULL DEFAULT '',
  payload TEXT NULL,
  contact_id BIGINT NULL,
  note VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_ext_events (workspace_id, project_id, created_at)
);
CREATE TABLE IF NOT EXISTS crm_whatsapp_settings (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  display_number VARCHAR(40) NOT NULL DEFAULT '',
  business_name VARCHAR(120) NOT NULL DEFAULT '',
  provider_status VARCHAR(16) NOT NULL DEFAULT 'not_connected',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_whatsapp_settings_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS crm_whatsapp_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  language VARCHAR(10) NOT NULL DEFAULT 'en_US',
  category VARCHAR(16) NOT NULL DEFAULT 'utility',
  body TEXT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_whatsapp_templates (project_id, name, language),
  INDEX idx_crm_whatsapp_templates_ws (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS launchpad_videos (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  step_key VARCHAR(40) NOT NULL,
  title VARCHAR(120) NOT NULL,
  url VARCHAR(500) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_launchpad_videos (workspace_id, project_id, step_key)
);
CREATE TABLE IF NOT EXISTS app_build_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  platform VARCHAR(8) NOT NULL,
  app_name VARCHAR(60) NOT NULL,
  bundle_id VARCHAR(120) NOT NULL DEFAULT '',
  icon_url VARCHAR(500) NOT NULL DEFAULT '',
  notes VARCHAR(500) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'requested',
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_app_build_requests_ws (workspace_id)
);
