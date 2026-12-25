-- 920_fcm_android.sql (Android app push, follow-up to migration 262). Additive only; MariaDB 10.11 and MySQL 8.
-- Replay-safe: CREATE TABLE IF NOT EXISTS, and the MODIFY simply restates the wider column.
--
-- push_devices.token widens 200 -> 512: an FCM registration token is longer than an APNs hex token (commonly
-- ~160-250 chars) and case-sensitive, so the 200-char column sized for APNs would truncate one and the truncated
-- token would never deliver. platform already exists (VARCHAR(8), 'android' fits).
-- fcm_config: ONE row (id=1), mirroring apns_config. project_id and client_email in clear; the service-account
-- private key sealed with AES-256-GCM under CONNECTOR_ENCRYPTION_KEY (src/vault.js, binding 'fcm_config:1').
-- Pasted by the operator; no environment variable.
ALTER TABLE push_devices MODIFY COLUMN token VARCHAR(512) NOT NULL;
CREATE TABLE IF NOT EXISTS fcm_config (
  id TINYINT NOT NULL PRIMARY KEY,
  project_id VARCHAR(30) NOT NULL,
  client_email VARCHAR(190) NOT NULL DEFAULT '',
  key_sealed TEXT NULL,
  updated_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;
