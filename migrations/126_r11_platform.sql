-- resumable
-- 126_r11_platform.sql (r11 platform track, 2026-10-05, BQ-06). TOTP two-factor sign-in (RFC 6238) on /account.
-- users.totp_secret: the base32 secret, sealed with AES-256-GCM under a key derived from SESSION_SECRET (two-factor helpers
-- in src/accounts.js); NULL = not enrolled. totp_pending: a secret shown during enrolment, not yet confirmed.
-- totp_enabled_at: set once a code from the app was verified. totp_last_step: the last accepted 30-second step, so a
-- code cannot be replayed. user_recovery_codes: ten one-time codes per enrolment, stored as SHA-256 hashes only.
-- Additive; re-running an ADD COLUMN that already applied is skipped by the migrator (ER_DUP_FIELDNAME). MySQL 8 and
-- MariaDB 10.11.
ALTER TABLE users ADD COLUMN totp_secret VARCHAR(255) NULL;
ALTER TABLE users ADD COLUMN totp_pending VARCHAR(255) NULL;
ALTER TABLE users ADD COLUMN totp_enabled_at DATETIME NULL;
ALTER TABLE users ADD COLUMN totp_last_step BIGINT NULL;
CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  code_hash CHAR(64) NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_recovery_code (user_id, code_hash),
  INDEX idx_recovery_user (user_id)
);
