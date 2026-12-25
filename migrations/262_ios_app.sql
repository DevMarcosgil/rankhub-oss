-- resumable
-- 260_ios_app.sql (iOS App Store app, spec 2026-10-04-ios-store-app-capacitor-design.md). Additive only; MySQL 8 and
-- MariaDB 10.11. One ADD COLUMN / ADD INDEX per statement and CREATE TABLE IF NOT EXISTS, so a replay after a crash is
-- safe. No CHARSET or COLLATE clause: the new tables take the database default, like the rest of the recent migrations.
--
-- login_tokens (004) gains kinds. kind: 'magic' (GoHighLevel one-time link, the default, unchanged), 'device' (the iPhone
--   app's long-lived token, 180 days, revocable on /account/devices; stored as SHA-256 like every token), 'handoff'
--   (two-minute one-time link a device token buys to set a browser session again after a WKWebView cookie purge).
--   workspace_id: where the device token was issued. session_version: the user's session_version at issue; a bump
--   (password change, sign out everywhere, 2FA change, deactivation) kills the token. mfa: issued from a session that
--   passed the second factor. parent_id: a handoff's device token. last_used_at: refreshed at most every 5 minutes.
-- push_devices: one row per iPhone install that allowed notifications (APNs device token, hex). token is unique: the same
--   phone signed in as someone else moves the row to that user. environment: 'production' (TestFlight, App Store) or
--   'sandbox' (Xcode debug builds). device_token_id: the login_tokens device row that registered it (revoking the device
--   removes its push row). A 410 or BadDeviceToken/Unregistered from APNs deletes the row.
-- crm_notification_prefs.push: per kind, send to phones (Web Push and the app). No row = the kind's default. The five new
--   iPhone kinds default OFF in code (Marcos turned notifications off); this column only stores an explicit choice.
-- apns_config: ONE row (id=1). Team ID and Key ID (10 characters each), bundle ID, and the .p8 private key sealed with
--   AES-256-GCM under CONNECTOR_ENCRYPTION_KEY (src/vault.js). Entered by the operator on /account/devices; no
--   environment variable. Team ID alone also feeds /.well-known/apple-app-site-association.
-- workspaces.delete_requested_at / _by: owner asked to delete the workspace (App Review 5.1.1(v)); the purge runs 7 days
--   later unless cancelled.
ALTER TABLE login_tokens ADD COLUMN kind VARCHAR(12) NOT NULL DEFAULT 'magic';
ALTER TABLE login_tokens ADD COLUMN device_name VARCHAR(80) NULL;
ALTER TABLE login_tokens ADD COLUMN revoked_at DATETIME NULL;
ALTER TABLE login_tokens ADD COLUMN workspace_id INT NULL;
ALTER TABLE login_tokens ADD COLUMN session_version INT NULL;
ALTER TABLE login_tokens ADD COLUMN mfa TINYINT NOT NULL DEFAULT 0;
ALTER TABLE login_tokens ADD COLUMN parent_id INT NULL;
ALTER TABLE login_tokens ADD COLUMN last_used_at DATETIME NULL;
ALTER TABLE login_tokens ADD INDEX idx_login_tokens_user_kind (user_id, kind);
CREATE TABLE IF NOT EXISTS push_devices (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  platform VARCHAR(8) NOT NULL DEFAULT 'ios',
  token VARCHAR(200) NOT NULL,
  environment VARCHAR(10) NOT NULL DEFAULT 'production',
  app_version VARCHAR(20) NULL,
  device_token_id INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NULL,
  last_sent_at DATETIME NULL,
  last_error VARCHAR(255) NULL,
  failures INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_push_devices_token (token),
  INDEX idx_push_devices_user (workspace_id, user_id)
) ENGINE=InnoDB;
ALTER TABLE crm_notification_prefs ADD COLUMN push TINYINT(1) NULL;
CREATE TABLE IF NOT EXISTS apns_config (
  id TINYINT NOT NULL PRIMARY KEY,
  team_id CHAR(10) NOT NULL,
  key_id CHAR(10) NOT NULL DEFAULT '',
  bundle_id VARCHAR(155) NOT NULL DEFAULT 'pro.centraltree.rankhub',
  key_sealed TEXT NULL,
  updated_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;
ALTER TABLE workspaces ADD COLUMN delete_requested_at DATETIME NULL;
ALTER TABLE workspaces ADD COLUMN delete_requested_by INT NULL;
