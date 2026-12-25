-- GHL lane batch B3 (2026-10-02): conversations inbox, messages, snippets (templates), consent/suppression and
-- campaign snapshots (ported from the ghl-clone starter's 008-messaging.sql). Sending is OFF: outbound messages stay
-- drafts until CRM_SEND_ENABLED=1 and a provider adapter exist; neither ships here. Every row carries workspace_id +
-- project_id. MariaDB 10.11 compatible: no generated columns, no CASE/IN in DDL, no functional indexes.
CREATE TABLE IF NOT EXISTS crm_conversations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  channel VARCHAR(8) NOT NULL,
  assigned_to INT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'open',
  starred TINYINT NOT NULL DEFAULT 0,
  last_message_id BIGINT NOT NULL DEFAULT 0,
  last_message_at DATETIME(3) NULL,
  last_preview VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_conversation (project_id, contact_id, channel),
  INDEX idx_crm_conversations (workspace_id, project_id, status, last_message_at)
);

CREATE TABLE IF NOT EXISTS crm_conversation_reads (
  conversation_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  last_read_id BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id)
);

-- direction: outbound | inbound | note. status: draft | blocked | received | note | discarded (sent/delivered come
-- with a provider later). destination is frozen at draft time; a changed address needs a new draft.
CREATE TABLE IF NOT EXISTS crm_messages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  conversation_id BIGINT NOT NULL,
  channel VARCHAR(8) NOT NULL,
  direction VARCHAR(8) NOT NULL,
  destination VARCHAR(254) NOT NULL DEFAULT '',
  subject VARCHAR(200) NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  status VARCHAR(12) NOT NULL,
  blocked_reason VARCHAR(200) NOT NULL DEFAULT '',
  campaign_id BIGINT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_messages (workspace_id, conversation_id, id),
  INDEX idx_crm_messages_status (workspace_id, project_id, status)
);

CREATE TABLE IF NOT EXISTS crm_message_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  channel VARCHAR(8) NOT NULL,
  subject VARCHAR(200) NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_templates (workspace_id, project_id, channel)
);

-- Consent is explicit and tied to the address it was given for. status: granted | unknown | revoked.
CREATE TABLE IF NOT EXISTS crm_consent (
  contact_id BIGINT NOT NULL,
  channel VARCHAR(8) NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  address VARCHAR(254) NOT NULL,
  status VARCHAR(8) NOT NULL,
  suppressed TINYINT NOT NULL DEFAULT 0,
  source VARCHAR(120) NOT NULL,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (contact_id, channel),
  INDEX idx_crm_consent (workspace_id, project_id, channel, status)
);

CREATE TABLE IF NOT EXISTS crm_campaigns (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  channel VARCHAR(8) NOT NULL,
  subject VARCHAR(200) NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  list_id BIGINT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  snapshot_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_campaigns (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS crm_campaign_recipients (
  campaign_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  destination VARCHAR(254) NOT NULL DEFAULT '',
  eligibility VARCHAR(10) NOT NULL,
  reason VARCHAR(120) NOT NULL DEFAULT '',
  message_id BIGINT NULL,
  PRIMARY KEY (campaign_id, contact_id),
  INDEX idx_crm_recipients (workspace_id, project_id, campaign_id)
);
