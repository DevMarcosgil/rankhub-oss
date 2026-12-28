-- 946_g02_oauth_mcp.sql (G-02, Dec 27, 2026): OAuth 2.1 remote MCP — the MCP spec 2025-11-25
-- authorization floor on top of the migration-306 OAuth provider. Additive and idempotent only.
--
--   oauth_apps.registration       'developer' (registered in Settings > Developer apps, the only
--                                 kind before this migration) | 'dynamic' (RFC 7591 Dynamic Client
--                                 Registration via POST /oauth/register — remote MCP clients
--                                 self-register; they are connection clients, never marketplace
--                                 listings, and the per-user consent screen is their gate).
--   oauth_apps.token_auth_method  'client_secret_post' (default, every pre-existing app) |
--                                 'client_secret_basic' | 'none' (public client: no secret exists;
--                                 PKCE S256 — already mandatory for every app — is the proof).
--   oauth_codes.audience          the RFC 8707 resource the code was issued for
--                                 (<APP_URL>/mcp or <APP_URL>/api/v1); NULL = pre-G-02 code,
--                                 accepted for either resource exactly as before.
--   oauth_tokens.audience         the same binding, carried onto the grant and enforced at
--                                 request time: an MCP-bound token does not work on /api/v1 and
--                                 an API-bound token does not work on /mcp. NULL = legacy grant.
--   mcp_oauth_audit_log           one row per OAuth-authenticated MCP tools/call: which app,
--                                 which token, which tool, write or read, the scope the tool
--                                 required, and the HTTP status the call produced. API-key MCP
--                                 calls are NOT here (they ride the harness work log already).
ALTER TABLE oauth_apps ADD COLUMN IF NOT EXISTS registration VARCHAR(12) NOT NULL DEFAULT 'developer';
ALTER TABLE oauth_apps ADD COLUMN IF NOT EXISTS token_auth_method VARCHAR(24) NOT NULL DEFAULT 'client_secret_post';
ALTER TABLE oauth_codes ADD COLUMN IF NOT EXISTS audience VARCHAR(300) NULL;
ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS audience VARCHAR(300) NULL;

CREATE TABLE IF NOT EXISTS mcp_oauth_audit_log (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  app_id BIGINT NOT NULL,
  token_id BIGINT NOT NULL,
  tool_name VARCHAR(191) NOT NULL,
  is_write TINYINT NOT NULL DEFAULT 0,
  required_scope VARCHAR(20) NULL,
  status INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  INDEX idx_mcp_oauth_audit_ws (workspace_id, created_at),
  INDEX idx_mcp_oauth_audit_app (app_id, created_at)
);
