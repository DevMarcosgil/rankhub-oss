-- resumable
-- JobNimbus parity batch 5 (2026-10-04): communication. Outbound email adapter behind a per-workspace switch that is
-- OFF by default (Marcos has not approved customer email), delivery status, open pixel, quiet hours, daily cap,
-- email-in (IMAP) routing token, note types + private notes, and the notification center.
--
-- crm_workspace_settings is shared with batch 105 (display name format, calendar hours). Its CREATE below is the same
-- shape as 105's, so whichever file runs first creates it and the other's CREATE is a no-op; this batch's settings are
-- plain ADD COLUMNs (the runner skips a column that already exists).
--   outbound_email   1 = email drafts may really be sent over SMTP. Default 0: "Send" blocks with a reason.
--   sender_*         From name, From address and Reply-To for this workspace ('' = SMTP_FROM).
--   email_daily_cap  sent + sending emails per workspace per local day; overflow waits for the next morning.
--   quiet_*          no customer email between quiet_start and quiet_end in the contact's time zone
--                    (crm_contacts.timezone, else quiet_tz); a send in the window is queued until it ends.
--   track_opens      1 = add a 1x1 pixel (/o/<token>.gif). Default 0.
--   inbound_token    routes BCC / forwarded mail sent to log+<token>@<mailbox domain> to this workspace.
-- crm_messages.status gains queued | sending | sent | failed | logged (a BCC copy of mail staff sent themselves).
CREATE TABLE IF NOT EXISTS crm_workspace_settings (
  workspace_id INT NOT NULL PRIMARY KEY,
  display_name_format VARCHAR(16) NOT NULL DEFAULT 'first_last',
  cal_hours_start TINYINT NOT NULL DEFAULT 7,
  cal_hours_end TINYINT NOT NULL DEFAULT 19,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
ALTER TABLE crm_workspace_settings ADD COLUMN outbound_email TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE crm_workspace_settings ADD COLUMN sender_name VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE crm_workspace_settings ADD COLUMN sender_email VARCHAR(254) NOT NULL DEFAULT '';
ALTER TABLE crm_workspace_settings ADD COLUMN reply_to VARCHAR(254) NOT NULL DEFAULT '';
ALTER TABLE crm_workspace_settings ADD COLUMN email_daily_cap INT NOT NULL DEFAULT 200;
ALTER TABLE crm_workspace_settings ADD COLUMN quiet_start CHAR(5) NOT NULL DEFAULT '21:00';
ALTER TABLE crm_workspace_settings ADD COLUMN quiet_end CHAR(5) NOT NULL DEFAULT '08:00';
ALTER TABLE crm_workspace_settings ADD COLUMN quiet_tz VARCHAR(40) NOT NULL DEFAULT 'America/New_York';
ALTER TABLE crm_workspace_settings ADD COLUMN track_opens TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE crm_workspace_settings ADD COLUMN inbound_token CHAR(16) NULL;
ALTER TABLE crm_workspace_settings ADD COLUMN dns_result VARCHAR(1000) NOT NULL DEFAULT '';
ALTER TABLE crm_workspace_settings ADD COLUMN email_updated_by INT NULL;
ALTER TABLE crm_workspace_settings ADD UNIQUE INDEX uq_crm_ws_inbound_token (inbound_token);
ALTER TABLE crm_contacts ADD COLUMN timezone VARCHAR(40) NULL;
ALTER TABLE crm_messages ADD COLUMN provider_message_id VARCHAR(255) NULL;
ALTER TABLE crm_messages ADD COLUMN provider_response VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE crm_messages ADD COLUMN delivery_error VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE crm_messages ADD COLUMN sent_at DATETIME(3) NULL;
ALTER TABLE crm_messages ADD COLUMN queued_until DATETIME NULL;
ALTER TABLE crm_messages ADD COLUMN open_token CHAR(32) NULL;
ALTER TABLE crm_messages ADD COLUMN opened_at DATETIME(3) NULL;
ALTER TABLE crm_messages ADD COLUMN open_count INT NOT NULL DEFAULT 0;
ALTER TABLE crm_messages ADD COLUMN external_id VARCHAR(255) NULL;
ALTER TABLE crm_messages ADD INDEX idx_crm_messages_open (open_token);
ALTER TABLE crm_messages ADD INDEX idx_crm_messages_sent (workspace_id, channel, status, sent_at);
ALTER TABLE crm_messages ADD INDEX idx_crm_messages_ext (workspace_id, external_id);
ALTER TABLE crm_messages ADD INDEX idx_crm_messages_pmid (provider_message_id);
-- note_type: general | call | meeting | site_visit. is_private: only the author and owner/admin see the note.
ALTER TABLE crm_notes ADD COLUMN note_type VARCHAR(12) NOT NULL DEFAULT 'general';
ALTER TABLE crm_notes ADD COLUMN is_private TINYINT(1) NOT NULL DEFAULT 0;
-- Review requests gain a kind: review (the B7 machinery) or referral (same machinery, referral template).
ALTER TABLE crm_review_requests ADD COLUMN kind VARCHAR(10) NOT NULL DEFAULT 'review';
ALTER TABLE crm_review_settings ADD COLUMN referral_url VARCHAR(1000) NOT NULL DEFAULT '';
ALTER TABLE crm_review_settings ADD COLUMN referral_subject VARCHAR(200) NOT NULL DEFAULT '';
ALTER TABLE crm_review_settings ADD COLUMN referral_text TEXT NULL;
-- Notification center. kind: mention | message_received | task_assigned | task_due | job_status | report_alert |
-- workflow_notification. project_id is NULL for workspace-wide items. url is an app path, never an outside link.
CREATE TABLE IF NOT EXISTS crm_notifications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  user_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  title VARCHAR(200) NOT NULL,
  body VARCHAR(1000) NOT NULL DEFAULT '',
  url VARCHAR(500) NOT NULL DEFAULT '',
  read_at DATETIME(3) NULL,
  emailed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_notifications_user (workspace_id, user_id, read_at, id)
);
-- Per-user delivery choice per kind. No row = in-app on, email off.
CREATE TABLE IF NOT EXISTS crm_notification_prefs (
  user_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  workspace_id INT NOT NULL,
  in_app TINYINT(1) NOT NULL DEFAULT 1,
  email TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, kind)
);
