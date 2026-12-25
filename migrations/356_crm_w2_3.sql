-- resumable
-- GoHighLevel parity W2.3 (email tracking and provider webhooks, stats drill-down, tagging from stats, blocked domains, sender verification and
-- priority, per-type sending domains, topic preferences, system email wording, builder block library, brand board extras, Postmaster Tools).
-- Additive and replay-safe: new tables and new columns with defaults; no existing row is rewritten.
--   crm_email_providers       + webhook_token (names the provider config in the public URL) and webhook_key (sealed signing key) (D-A1-115)
--   crm_email_events          every verified provider event, one row per provider event id, so a replay does nothing twice (D-A1-115)
--   crm_email_link_clicks           clicks per message and link, so a campaign shows unique and total clicks per link (D-A5-068)
--   crm_campaign_tagging      a campaign's "tag openers" and "tag clickers" settings (D-A5-066)
--   crm_tag_log               who was tagged, by which campaign, by hand or automatically (D-A5-066)
--   crm_blocked_domains       recipient domains this workspace never mails (D-A1-118)
--   crm_sender_verifications  a from-address confirmed by a link sent to that address (D-A1-119)
--   crm_workspace_settings    + require_verified_sender
--   crm_user_senders          a person's own From name and address (D-A1-122)
--   crm_campaigns             + sender_name, sender_email (campaign level sender), topic_id (D-A1-122, D-A2-043)
--   crm_email_topics          preference topics a contact can opt out of one by one (D-A2-043)
--   crm_topic_optouts         contact opted out of one topic (D-A2-043)
--   crm_system_templates      workspace wording for system emails (password reset, verification, invitation, change code) (D-A1-123)
--   crm_email_type_domains    the sending domain for marketing, transactional and calendar mail (D-A2-110)
--   crm_saved_blocks          email builder block library (GHL-291)
--   crm_brand_boards          + logo2_url (second logo) (GHL-320)
--   crm_postmaster            Google Postmaster Tools connection, behind CRM_POSTMASTER (D-A2-045)
--   crm_email_diag            the last blocklist and header check result per workspace (D-A1-117)
ALTER TABLE crm_email_providers ADD COLUMN webhook_token CHAR(32) NULL;
ALTER TABLE crm_email_providers ADD COLUMN webhook_key TEXT NULL;
ALTER TABLE crm_email_providers ADD UNIQUE KEY uq_crm_email_provider_hook (webhook_token);

CREATE TABLE IF NOT EXISTS crm_email_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  provider_id BIGINT NOT NULL,
  event_id VARCHAR(100) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  message_id BIGINT NULL,
  address VARCHAR(254) NOT NULL DEFAULT '',
  outcome VARCHAR(20) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_email_event (provider_id, event_id),
  INDEX idx_crm_email_events (workspace_id, id)
);

CREATE TABLE IF NOT EXISTS crm_email_link_clicks (
  message_id BIGINT NOT NULL,
  link_index SMALLINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id BIGINT NULL,
  clicks INT NOT NULL DEFAULT 0,
  first_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (message_id, link_index),
  INDEX idx_crm_email_link_clicks (workspace_id, campaign_id)
);

CREATE TABLE IF NOT EXISTS crm_campaign_tagging (
  campaign_id BIGINT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  open_tag VARCHAR(50) NOT NULL DEFAULT '',
  click_tag VARCHAR(50) NOT NULL DEFAULT '',
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS crm_tag_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id BIGINT NULL,
  contact_id BIGINT NOT NULL,
  tag VARCHAR(50) NOT NULL,
  source VARCHAR(12) NOT NULL,
  user_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_tag_log (workspace_id, project_id, id),
  INDEX idx_crm_tag_log_campaign (workspace_id, campaign_id)
);

CREATE TABLE IF NOT EXISTS crm_blocked_domains (
  workspace_id INT NOT NULL,
  domain VARCHAR(253) NOT NULL,
  reason VARCHAR(160) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, domain)
);

CREATE TABLE IF NOT EXISTS crm_sender_verifications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  address VARCHAR(254) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  requested_by INT NULL,
  requested_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME NOT NULL,
  verified_at DATETIME NULL,
  UNIQUE KEY uq_crm_sender_verification (token_hash),
  INDEX idx_crm_sender_verification (workspace_id, address)
);
ALTER TABLE crm_workspace_settings ADD COLUMN require_verified_sender TINYINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS crm_user_senders (
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  from_name VARCHAR(120) NOT NULL DEFAULT '',
  from_email VARCHAR(254) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
);
ALTER TABLE crm_campaigns ADD COLUMN sender_name VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE crm_campaigns ADD COLUMN sender_email VARCHAR(254) NOT NULL DEFAULT '';
ALTER TABLE crm_campaigns ADD COLUMN topic_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS crm_email_topics (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  description VARCHAR(240) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_email_topic (project_id, name),
  INDEX idx_crm_email_topics (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_topic_optouts (
  workspace_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  topic_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (contact_id, topic_id),
  INDEX idx_crm_topic_optouts (workspace_id, topic_id)
);

CREATE TABLE IF NOT EXISTS crm_system_templates (
  workspace_id INT NOT NULL,
  tmpl_key VARCHAR(40) NOT NULL,
  subject VARCHAR(200) NOT NULL,
  body TEXT NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, tmpl_key)
);

CREATE TABLE IF NOT EXISTS crm_email_type_domains (
  workspace_id INT NOT NULL,
  email_type VARCHAR(12) NOT NULL,
  domain VARCHAR(253) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, email_type)
);

CREATE TABLE IF NOT EXISTS crm_saved_blocks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  block TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_saved_block (project_id, name),
  INDEX idx_crm_saved_blocks (workspace_id, project_id)
);

ALTER TABLE crm_brand_boards ADD COLUMN logo2_url VARCHAR(500) NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS crm_postmaster (
  workspace_id INT NOT NULL PRIMARY KEY,
  domain VARCHAR(253) NOT NULL DEFAULT '',
  secret TEXT NULL,
  last_status VARCHAR(12) NOT NULL DEFAULT 'untested',
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  last_checked_at DATETIME NULL,
  snapshot MEDIUMTEXT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS crm_email_diag (
  workspace_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  result MEDIUMTEXT NOT NULL,
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, kind)
);

-- Mailgun signature tokens already seen (a token is accepted once inside the replay window; rows older than a day are removed as new ones arrive).
CREATE TABLE IF NOT EXISTS crm_email_webhook_tokens (
  provider_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (provider_id, token_hash),
  INDEX idx_crm_email_webhook_tokens (seen_at)
);
