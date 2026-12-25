-- resumable
-- GoHighLevel parity W2.4 (WhatsApp templates and interactive messages, Messenger and Instagram DMs, SMS opt-out text, DNS auto-setup, email dashboard).
-- Additive and replay-safe: new tables and new columns with defaults; no existing row is rewritten.
--   crm_whatsapp_templates       + spec_json (header, footer, buttons, examples), rejected_reason, cloned_from, submitted_at   (D-A2-122, 126, 127, 129)
--   crm_whatsapp_settings        + optout_button_text, marketing_optout: the opt-out button added to marketing templates       (D-A2-127)
--   crm_messages                 + wa_payload: components, interactive body or media of one WhatsApp send                      (D-A2-123, 124, 125, 126)
--   crm_wa_scheduled             a template send waiting for its date and time                                                 (GHL-031)
--   crm_wa_flows / _submissions  WhatsApp Flows sent from RankHub and the answers that came back                                (D-A2-125)
--   crm_wa_identities            a contact's WhatsApp username and business-scoped user id                                    (D-A2-128)
--   crm_social_dm_links          who a Messenger or Instagram sender is in the CRM                                             (GHL-028)
--   crm_dm_quick_replies         saved quick-reply button sets for Messenger and Instagram chats                               (GHL-029)
--   crm_sms_compliance           the opt-out line and sender name added to texts                                               (D-A1-104)
--   crm_dns_connections          a workspace's own DNS host token (Cloudflare) for creating the sending-domain records        (GHL-132)
ALTER TABLE crm_whatsapp_templates ADD COLUMN spec_json MEDIUMTEXT NULL;
ALTER TABLE crm_whatsapp_templates ADD COLUMN rejected_reason VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE crm_whatsapp_templates ADD COLUMN cloned_from BIGINT NULL;
ALTER TABLE crm_whatsapp_templates ADD COLUMN submitted_at DATETIME NULL;

ALTER TABLE crm_whatsapp_settings ADD COLUMN optout_button_text VARCHAR(25) NOT NULL DEFAULT 'Stop promotions';
ALTER TABLE crm_whatsapp_settings ADD COLUMN marketing_optout TINYINT NOT NULL DEFAULT 1;

ALTER TABLE crm_messages ADD COLUMN wa_payload MEDIUMTEXT NULL;

CREATE TABLE IF NOT EXISTS crm_wa_scheduled (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  template VARCHAR(100) NOT NULL,
  variables TEXT NULL,
  send_at DATETIME(3) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'scheduled',
  reason VARCHAR(255) NOT NULL DEFAULT '',
  message_id BIGINT NULL,
  source VARCHAR(12) NOT NULL DEFAULT 'person',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_wa_scheduled (workspace_id, project_id, status, send_at)
);

CREATE TABLE IF NOT EXISTS crm_wa_flows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  flow_id VARCHAR(40) NOT NULL DEFAULT '',
  cta VARCHAR(20) NOT NULL DEFAULT 'Open form',
  fields_json TEXT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wa_flows (project_id, name),
  INDEX idx_crm_wa_flows (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_wa_flow_submissions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  flow_row_id BIGINT NULL,
  contact_id BIGINT NOT NULL,
  message_key VARCHAR(120) NOT NULL,
  answers_json TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wa_flow_sub (workspace_id, message_key),
  INDEX idx_crm_wa_flow_sub (workspace_id, project_id, flow_row_id, id)
);

CREATE TABLE IF NOT EXISTS crm_wa_identities (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  user_id VARCHAR(80) NOT NULL,
  username VARCHAR(60) NOT NULL DEFAULT '',
  last_inbound_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_wa_identity (project_id, user_id),
  INDEX idx_crm_wa_identity (workspace_id, project_id, contact_id)
);

CREATE TABLE IF NOT EXISTS crm_social_dm_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  network VARCHAR(10) NOT NULL,
  sender_id VARCHAR(80) NOT NULL,
  contact_id BIGINT NOT NULL,
  sender_name VARCHAR(160) NOT NULL DEFAULT '',
  last_inbound_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_dm_link (project_id, network, sender_id),
  INDEX idx_crm_dm_link (workspace_id, project_id, contact_id)
);
CREATE TABLE IF NOT EXISTS crm_dm_quick_replies (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  prompt VARCHAR(640) NOT NULL,
  options_json TEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_dm_qr (project_id, name),
  INDEX idx_crm_dm_qr (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_sms_compliance (
  workspace_id INT NOT NULL PRIMARY KEY,
  enabled TINYINT NOT NULL DEFAULT 0,
  optout_text VARCHAR(160) NOT NULL DEFAULT 'Reply STOP to opt out.',
  sender_name VARCHAR(40) NOT NULL DEFAULT '',
  first_only TINYINT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS crm_dns_connections (
  workspace_id INT NOT NULL PRIMARY KEY,
  provider VARCHAR(12) NOT NULL DEFAULT 'cloudflare',
  zone_id VARCHAR(40) NOT NULL,
  zone_name VARCHAR(253) NOT NULL DEFAULT '',
  secret TEXT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'untested',
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  last_run_json TEXT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
