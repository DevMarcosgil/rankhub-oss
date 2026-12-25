-- 265 (GHL parity lane 2, Conversations): saved and shared inbox views, response-time SLA setting, native website chat.
--   crm_inbox_views      a named filter set. shared=0 is private to owner_user_id, shared=1 is visible to the workspace.
--                        filters is a small JSON object (filter, channel, assigned, tag, sla, search), validated in code.
--   crm_sla_settings     one row per workspace: target first-response time and the "due soon" warning window.
--   crm_chat_widgets     one embeddable website chat per row. token is the public key in the snippet.
--   crm_chat_visitors    one anonymous visitor session. visitor_token is the secret the browser keeps and sends in a
--                        POST body (never in a URL). It maps to ONE contact and ONE chat conversation made for that visitor.
-- crm_conversations.channel is VARCHAR(8), so the new value 'chat' needs no column change.
CREATE TABLE IF NOT EXISTS crm_inbox_views (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  owner_user_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  shared TINYINT NOT NULL DEFAULT 0,
  filters TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_crm_inbox_views (workspace_id, shared, owner_user_id)
);

CREATE TABLE IF NOT EXISTS crm_sla_settings (
  workspace_id INT NOT NULL PRIMARY KEY,
  enabled TINYINT NOT NULL DEFAULT 0,
  first_response_minutes INT NOT NULL DEFAULT 60,
  due_soon_minutes INT NOT NULL DEFAULT 15,
  updated_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS crm_chat_widgets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  name VARCHAR(80) NOT NULL,
  enabled TINYINT NOT NULL DEFAULT 1,
  allowed_origins VARCHAR(500) NOT NULL DEFAULT '',
  greeting VARCHAR(200) NOT NULL DEFAULT 'Hi! How can we help?',
  color CHAR(7) NOT NULL DEFAULT '#1f6feb',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_chat_widget_token (token),
  INDEX idx_crm_chat_widgets (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_chat_visitors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  widget_id BIGINT NOT NULL,
  visitor_token CHAR(32) NOT NULL,
  contact_id BIGINT NULL,
  conversation_id BIGINT NULL,
  message_count INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_chat_visitor_token (visitor_token),
  INDEX idx_crm_chat_visitors (workspace_id, widget_id)
);
