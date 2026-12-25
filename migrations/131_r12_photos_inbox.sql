-- resumable
-- 131_r12_photos_inbox.sql (round 12, track 4: photos + inbox, 2026-10-06). MariaDB 10.11 and MySQL 8. Replay-safe:
-- an existing column or index is skipped by the runner, tables are CREATE TABLE IF NOT EXISTS.
--   BUG-020  field_photos.thumb_source: 'client' (sent with the upload), 'server' (made here from the original),
--            'none' (tried, nothing could be made: the lazy thumb path does not try again). NULL = not tried yet.
--   BQ-38    field_photos.transcript*: a video's transcript, its state (queued | done | failed), provider, error,
--            cost and time. The transcriber ships "not configured" (no speech-to-text credential exists).
--   BQ-19    crm_campaigns.blocks: the email builder's blocks (JSON); body keeps the plain-text rendering.
--            crm_email_templates: saved block templates (list, duplicate, delete). crm_messages.click_count +
--            clicked_at: the click redirect /k/<open token>/<n> (only messages sent with open tracking carry a token).
--   BQ-20    crm_webchat_widgets: one per website (public token, allowed origins, greeting, on/off).
--            crm_webchat_sessions: one visitor = one new contact + one 'chat' conversation, found by a secret
--            visitor token the widget keeps in the visitor's browser.
ALTER TABLE field_photos ADD COLUMN thumb_source VARCHAR(8) NULL;
ALTER TABLE field_photos ADD COLUMN transcript MEDIUMTEXT NULL;
ALTER TABLE field_photos ADD COLUMN transcript_status VARCHAR(12) NULL;
ALTER TABLE field_photos ADD COLUMN transcript_provider VARCHAR(40) NULL;
ALTER TABLE field_photos ADD COLUMN transcript_error VARCHAR(255) NULL;
ALTER TABLE field_photos ADD COLUMN transcript_cost_usd DECIMAL(10,4) NULL;
ALTER TABLE field_photos ADD COLUMN transcript_at DATETIME NULL;

ALTER TABLE crm_campaigns ADD COLUMN blocks MEDIUMTEXT NULL;
ALTER TABLE crm_messages ADD COLUMN click_count INT NOT NULL DEFAULT 0;
ALTER TABLE crm_messages ADD COLUMN clicked_at DATETIME(3) NULL;
ALTER TABLE crm_messages ADD INDEX idx_crm_messages_campaign (workspace_id, campaign_id);

CREATE TABLE IF NOT EXISTS crm_email_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  subject VARCHAR(200) NOT NULL DEFAULT '',
  blocks MEDIUMTEXT NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_email_templates (workspace_id, project_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_webchat_widgets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  name VARCHAR(80) NOT NULL,
  allowed_origins TEXT NOT NULL,
  greeting VARCHAR(200) NOT NULL DEFAULT '',
  active TINYINT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_webchat_token (token),
  INDEX idx_crm_webchat_widgets (workspace_id, project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_webchat_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  widget_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  visitor_token CHAR(32) NOT NULL,
  contact_id BIGINT NOT NULL,
  conversation_id BIGINT NOT NULL,
  origin VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at DATETIME(3) NULL,
  UNIQUE KEY uq_crm_webchat_visitor (visitor_token),
  INDEX idx_crm_webchat_sessions (workspace_id, widget_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
