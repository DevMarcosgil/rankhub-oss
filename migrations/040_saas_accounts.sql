-- Existing users are grandfathered; all new accounts must confirm their email.
ALTER TABLE users ADD COLUMN email_verified_at DATETIME NULL, ADD COLUMN session_version INT NOT NULL DEFAULT 0;
UPDATE users SET email_verified_at = created_at;
ALTER TABLE api_keys ADD COLUMN scopes JSON NULL, ADD COLUMN created_by INT NULL, ADD COLUMN expires_at DATETIME NULL, ADD COLUMN revoked_at DATETIME NULL;

CREATE TABLE IF NOT EXISTS account_tokens (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  purpose VARCHAR(24) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at DATETIME NOT NULL,
  consumed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_account_token_user (user_id, purpose)
);

CREATE TABLE IF NOT EXISTS workspace_invitations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  email VARCHAR(191) NOT NULL,
  role VARCHAR(16) NOT NULL,
  token_hash CHAR(64) NOT NULL UNIQUE,
  invited_by INT NOT NULL,
  expires_at DATETIME NOT NULL,
  accepted_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_invitation_ws (workspace_id, email)
);

CREATE TABLE IF NOT EXISTS security_rate_limits (
  bucket_hash CHAR(64) PRIMARY KEY,
  hits INT NOT NULL DEFAULT 1,
  expires_at DATETIME NOT NULL,
  INDEX idx_rate_expiry (expires_at)
);
