-- 914_admin_consoles.sql (Two-console admin layer substrate, 2026-12-20)
-- Shared substrate for the Platform Console + Business Console user lifecycle
-- (Marcos-approved design, Dec 20 2026; rulings R1 rank rule / R2 runbook
-- recovery / R3 soft delete with a 20-day restore window):
--   * users.must_change_at — forced password change, enforced by middleware
--     (src/user-lifecycle.js + the wall in src/app.js), not a login redirect.
--   * users.reset_expires_at — the one-time reset credential's ~1h life; the
--     credential itself is the password (scrypt hash at rest) and its SHA-256
--     is recorded in user_reset_tokens. Plaintext exists only in the response
--     that creates it.
--   * users.deleted_* — soft delete for the offboard flow: the row, its role
--     and a JSON snapshot of its workspace memberships are kept for the
--     20-day restore window (owner / Platform Super restore only).
--   * sign_in_events — failed/refused sign-ins, so a workspace owner can see
--     WHY a teammate cannot sign in (Business Console B17) and the platform
--     failure queue can see bursts. No passwords, ever.
-- Additive + idempotent (the runner tolerates already-applied ADD COLUMN).

ALTER TABLE users ADD COLUMN must_change_at DATETIME(3) NULL;
ALTER TABLE users ADD COLUMN must_change_note VARCHAR(191) NULL;
ALTER TABLE users ADD COLUMN reset_expires_at DATETIME(3) NULL;
ALTER TABLE users ADD COLUMN deleted_at DATETIME(3) NULL;
ALTER TABLE users ADD COLUMN deleted_by INT NULL;
ALTER TABLE users ADD COLUMN delete_purge_after DATETIME(3) NULL;
ALTER TABLE users ADD COLUMN deleted_role VARCHAR(20) NULL;
ALTER TABLE users ADD COLUMN deleted_memberships JSON NULL;

CREATE TABLE IF NOT EXISTS user_reset_tokens (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  workspace_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  created_by INT NULL,
  created_via VARCHAR(20) NOT NULL DEFAULT 'business',
  expires_at DATETIME(3) NOT NULL,
  consumed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_user_reset_tokens_user (user_id, id),
  INDEX idx_user_reset_tokens_hash (token_hash)
);

CREATE TABLE IF NOT EXISTS sign_in_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(191) NOT NULL,
  user_id INT NULL,
  workspace_id INT NULL,
  outcome VARCHAR(20) NOT NULL,
  reason VARCHAR(80) NULL,
  ip VARCHAR(45) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_sign_in_events_ws (workspace_id, id),
  INDEX idx_sign_in_events_email (email, id)
);
