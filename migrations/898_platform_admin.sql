-- 898_platform_admin.sql (Platform IT Dashboard v1, 2026-12-20)
-- Platform-operator identity class above workspaces (Marcos D1-D5 rulings, Dec 20 2026).
-- Tables are platform-owned: platform_audit_log rows belong to the platform, never to a
-- tenant workspace; target_workspace_id only records which tenant a row concerns.
-- Audit is append-only: BEFORE UPDATE / BEFORE DELETE triggers SIGNAL-fail, and rows are
-- hash-chained (row_hash = SHA-256(prev_hash || session || admin || target || action ||
-- canonical detail || created_at)) so tampering that bypassed the triggers still breaks
-- verification. Additive + idempotent.

CREATE TABLE IF NOT EXISTS platform_admin_state (
  id TINYINT PRIMARY KEY,
  sessions_epoch BIGINT NOT NULL DEFAULT 1,
  epoch_bumped_at DATETIME(3) NULL,
  epoch_bumped_by INT NULL
);
INSERT IGNORE INTO platform_admin_state (id, sessions_epoch) VALUES (1, 1);

CREATE TABLE IF NOT EXISTS platform_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  admin_user_id INT NOT NULL,
  admin_workspace_id INT NOT NULL,
  target_workspace_id INT NOT NULL,
  level TINYINT NOT NULL,
  reason_code VARCHAR(40) NOT NULL,
  reason_note VARCHAR(500) NULL,
  support_grant_id BIGINT NULL,
  epoch BIGINT NOT NULL,
  actor_session_version INT NOT NULL,
  mfa_rechallenged_at DATETIME(3) NULL,
  ip VARCHAR(45) NULL,
  user_agent VARCHAR(255) NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at DATETIME(3) NOT NULL,
  ended_at DATETIME(3) NULL,
  ended_reason VARCHAR(40) NULL,
  tenant_notice VARCHAR(20) NOT NULL DEFAULT 'security-page',
  INDEX idx_platform_sessions_admin (admin_user_id, ended_at),
  INDEX idx_platform_sessions_target (target_workspace_id, started_at),
  INDEX idx_platform_sessions_expiry (expires_at)
);

CREATE TABLE IF NOT EXISTS platform_audit_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  session_id BIGINT NULL,
  admin_user_id INT NOT NULL,
  target_workspace_id INT NULL,
  action VARCHAR(60) NOT NULL,
  detail JSON NULL,
  prev_hash CHAR(64) NOT NULL,
  row_hash CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_platform_audit_target (target_workspace_id, id),
  INDEX idx_platform_audit_admin (admin_user_id, id),
  INDEX idx_platform_audit_session (session_id, id)
);

-- Append-only backstop: any UPDATE or DELETE on the audit log fails at the DB layer.
DROP TRIGGER IF EXISTS platform_audit_no_update;
DROP TRIGGER IF EXISTS platform_audit_no_delete;
CREATE TRIGGER platform_audit_no_update BEFORE UPDATE ON platform_audit_log
  FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'platform_audit_log is append-only';
CREATE TRIGGER platform_audit_no_delete BEFORE DELETE ON platform_audit_log
  FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'platform_audit_log is append-only';
