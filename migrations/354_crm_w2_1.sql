-- resumable
-- GoHighLevel parity W2.1 (conversations inbox, chat widget, snippets, team chat, attachments). Additive and replay-safe:
-- new tables and new columns with defaults; no existing row is rewritten.
--   crm_snippet_folders         folders that group snippets (GHL-035, F-127)
--   crm_message_templates       + folder_id, shared (0 = only its author sees it), owner_id, file_ids (attachments a snippet carries)
--   crm_messages                + cc, bcc, source_type / source_name (which workflow, campaign, API call, widget or person made it)
--   crm_conversations           + deleted_at (a deleted conversation is hidden, never dropped; opening the thread again restores it)
--   crm_message_files           files attached to a message, a snippet or an API upload (bytes live in src/field/files.js storage)
--   crm_conversation_followers  who follows a conversation (follower filter)
--   crm_message_mentions        who was @mentioned in an internal note (mention filter)
--   crm_team_chats / _members / _messages   staff-to-staff chat inside a project (GHL-038)
--   crm_chat_events             widget loads / opens / chats started / forms sent, for the widget Insights tab (GHL-33)
--   crm_chat_flagged            likely-bot or surge messages held for review instead of dropped (D-A2-077)
--   crm_inbound_hooks           + append_message (a post with a message is added to the contact's thread, GHL-049)
--   crm_user_mailboxes          a person's own mailbox read into the inbox (D-A2-020), behind CRM_PERSONAL_INBOX, default off
CREATE TABLE IF NOT EXISTS crm_snippet_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_snippet_folder (project_id, name),
  INDEX idx_crm_snippet_folders (workspace_id, project_id)
);
ALTER TABLE crm_message_templates ADD COLUMN folder_id BIGINT NULL;
ALTER TABLE crm_message_templates ADD COLUMN shared TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_message_templates ADD COLUMN owner_id INT NULL;
ALTER TABLE crm_message_templates ADD COLUMN file_ids TEXT NULL;

ALTER TABLE crm_messages ADD COLUMN cc VARCHAR(600) NOT NULL DEFAULT '';
ALTER TABLE crm_messages ADD COLUMN bcc VARCHAR(600) NOT NULL DEFAULT '';
ALTER TABLE crm_messages ADD COLUMN source_type VARCHAR(16) NOT NULL DEFAULT '';
ALTER TABLE crm_messages ADD COLUMN source_name VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE crm_conversations ADD COLUMN deleted_at DATETIME NULL;

CREATE TABLE IF NOT EXISTS crm_message_files (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  message_id BIGINT NULL,
  template_id BIGINT NULL,
  name VARCHAR(200) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  storage_key VARCHAR(200) NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'ready',
  channel VARCHAR(8) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_message_files_msg (workspace_id, message_id),
  INDEX idx_crm_message_files_tpl (workspace_id, template_id)
);

CREATE TABLE IF NOT EXISTS crm_conversation_followers (
  conversation_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (conversation_id, user_id),
  INDEX idx_crm_followers_user (workspace_id, project_id, user_id)
);

CREATE TABLE IF NOT EXISTS crm_message_mentions (
  message_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  conversation_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  PRIMARY KEY (message_id, user_id),
  INDEX idx_crm_mentions_user (workspace_id, project_id, user_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS crm_team_chats (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  name VARCHAR(80) NOT NULL DEFAULT '',
  pair_key VARCHAR(40) NULL,
  created_by INT NULL,
  last_message_id BIGINT NOT NULL DEFAULT 0,
  last_message_at DATETIME(3) NULL,
  last_preview VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_team_chat_pair (project_id, pair_key),
  INDEX idx_crm_team_chats (workspace_id, project_id, last_message_at)
);
CREATE TABLE IF NOT EXISTS crm_team_chat_members (
  chat_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  workspace_id INT NOT NULL,
  last_read_id BIGINT NOT NULL DEFAULT 0,
  joined_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (chat_id, user_id),
  INDEX idx_crm_team_chat_members_user (workspace_id, user_id)
);
CREATE TABLE IF NOT EXISTS crm_team_chat_messages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  chat_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NULL,
  body TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_team_chat_messages (workspace_id, chat_id, id)
);

CREATE TABLE IF NOT EXISTS crm_chat_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  widget_id BIGINT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_chat_events (workspace_id, widget_id, kind, created_at)
);
CREATE TABLE IF NOT EXISTS crm_chat_flagged (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  widget_id BIGINT NOT NULL,
  reason VARCHAR(16) NOT NULL,
  name VARCHAR(80) NOT NULL DEFAULT '',
  email VARCHAR(254) NOT NULL DEFAULT '',
  phone VARCHAR(24) NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  page VARCHAR(200) NOT NULL DEFAULT '',
  fields TEXT NULL,
  visitor_token CHAR(32) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  handled_by INT NULL,
  handled_at DATETIME(3) NULL,
  INDEX idx_crm_chat_flagged (workspace_id, project_id, status, id)
);

ALTER TABLE crm_inbound_hooks ADD COLUMN append_message TINYINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS crm_user_mailboxes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  address VARCHAR(254) NOT NULL,
  host VARCHAR(200) NOT NULL,
  port INT NOT NULL DEFAULT 993,
  username VARCHAR(254) NOT NULL,
  secret TEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  last_polled_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_user_mailbox (workspace_id, user_id, address),
  INDEX idx_crm_user_mailboxes (workspace_id, project_id, status)
);
