-- resumable
-- 127_push_notifications.sql (push notifications, 2026-10-05). Phone/browser Web Push for in-app notifications.
-- push_vapid: ONE row (id=1), the server's VAPID key pair, generated on first use (no environment variable). The
-- private key is sealed with AES-256-GCM under CONNECTOR_ENCRYPTION_KEY (src/vault.js), bound to 'push_vapid:1'.
-- push_subscriptions: one row per browser/device a user enabled push on (endpoint + p256dh/auth keys from the
-- browser's PushManager). endpoint_hash = SHA-256 of the endpoint, unique: the same browser signing in as someone else
-- moves the row to that user. A 404/410 from the push service deletes the row.
-- push_prefs: the per-user quiet switch (quiet=1: no pushes; the in-app notification still appears). No row = not quiet.
-- Additive only. MySQL 8 and MariaDB 10.11.
CREATE TABLE IF NOT EXISTS push_vapid (
  id TINYINT NOT NULL PRIMARY KEY,
  public_key VARCHAR(255) NOT NULL,
  private_sealed TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  endpoint VARCHAR(1024) NOT NULL,
  endpoint_hash CHAR(64) NOT NULL,
  p256dh VARCHAR(255) NOT NULL,
  auth VARCHAR(255) NOT NULL,
  label VARCHAR(120) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NULL,
  last_sent_at DATETIME NULL,
  last_error VARCHAR(255) NULL,
  failures INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_push_endpoint (endpoint_hash),
  INDEX idx_push_user (workspace_id, user_id)
);
CREATE TABLE IF NOT EXISTS push_prefs (
  user_id INT NOT NULL,
  workspace_id INT NOT NULL,
  quiet TINYINT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, workspace_id)
);
