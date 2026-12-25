-- resumable
-- 306_oauth_marketplace.sql (GHL parity wave 2, lane 15). RankHub as an OAuth 2.0 provider: third-party developers register
-- an app, a workspace owner/admin installs it through a consent screen, the app gets a scoped bearer token.
-- Additive only; no ENGINE / CHARSET / COLLATE; CREATE TABLE IF NOT EXISTS only.
--
-- oauth_apps: client_id is public (rhapp_ + 24 chars). client_secret is shown ONCE; only its SHA-256 is stored. redirect_uris
--   is a JSON list of exact https URLs (http only for localhost); matched byte for byte, never by prefix. scopes is the most the
--   app may ever ask for (read | run | write | publish; never admin). visibility private = installable only by the owner
--   workspace and the sub-accounts of that agency (capped at 5 workspaces); public = any workspace, but only once an operator
--   moved status pending_review -> active. status: draft | pending_review | active | suspended.
-- oauth_codes: single-use authorization code (10 minutes), SHA-256 only, bound to client, redirect URI, workspace, user and
--   the PKCE challenge (S256 only; PKCE is required for every app).
-- oauth_tokens: access token rho_ (1 hour) and refresh token rhr_ (30 days, rotated on use); SHA-256 only. A reused (already
--   rotated) refresh token revokes the whole grant. user_id = the person who consented; the token acts as that person's role,
--   capped by scopes.
-- oauth_installs: which workspace has which app, with the scopes granted. Revoking an install revokes its tokens.
CREATE TABLE IF NOT EXISTS oauth_apps (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  created_by INT NULL,
  name VARCHAR(80) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  logo_url VARCHAR(500) NOT NULL DEFAULT '',
  support_url VARCHAR(300) NOT NULL DEFAULT '',
  privacy_url VARCHAR(300) NOT NULL DEFAULT '',
  refund_policy VARCHAR(1000) NOT NULL DEFAULT '',
  client_id VARCHAR(40) NOT NULL,
  client_secret_hash CHAR(64) NOT NULL,
  redirect_uris TEXT NOT NULL,
  scopes VARCHAR(60) NOT NULL DEFAULT 'read',
  visibility VARCHAR(8) NOT NULL DEFAULT 'private',
  status VARCHAR(14) NOT NULL DEFAULT 'draft',
  reviewed_by INT NULL,
  reviewed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_oauth_apps_client (client_id),
  INDEX idx_oauth_apps_owner (workspace_id)
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash CHAR(64) NOT NULL PRIMARY KEY,
  app_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  scopes VARCHAR(60) NOT NULL,
  redirect_uri VARCHAR(500) NOT NULL,
  code_challenge CHAR(43) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  app_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  scopes VARCHAR(60) NOT NULL,
  access_hash CHAR(64) NOT NULL,
  refresh_hash CHAR(64) NULL,
  prev_refresh_hash CHAR(64) NULL,
  access_expires_at DATETIME NOT NULL,
  refresh_expires_at DATETIME NULL,
  revoked_at DATETIME NULL,
  last_used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_oauth_tokens_access (access_hash),
  INDEX idx_oauth_tokens_refresh (refresh_hash),
  INDEX idx_oauth_tokens_prev (prev_refresh_hash),
  INDEX idx_oauth_tokens_ws (workspace_id, app_id)
);
CREATE TABLE IF NOT EXISTS oauth_installs (
  app_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  installed_by INT NULL,
  scopes VARCHAR(60) NOT NULL,
  installed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at DATETIME NULL,
  PRIMARY KEY (app_id, workspace_id)
);
