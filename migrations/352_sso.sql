-- resumable
-- GoHighLevel parity W1.7 (D-A1-125, D-A1-126). Additive and replay-safe: one new table, no existing row is rewritten.
--   sso_providers   one OpenID Connect identity provider per workspace (Microsoft Entra ID, Okta or any OIDC provider), set up by the owner
--                   under Settings > Single sign-on. The client secret is sealed (src/vault.js), never stored in the clear.
--                   email_domains is the comma list of work-email domains this provider signs in; enabled = 0 until the owner switches it on.
--                   Sign in with Google needs no table: it is a server flag (SSO_GOOGLE_ENABLED) over the existing GOOGLE_CLIENT_ID/SECRET.
CREATE TABLE IF NOT EXISTS sso_providers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  label VARCHAR(80) NOT NULL DEFAULT '',
  issuer VARCHAR(300) NOT NULL,
  client_id VARCHAR(300) NOT NULL,
  client_secret_sealed TEXT NOT NULL,
  email_domains VARCHAR(500) NOT NULL DEFAULT '',
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_sso_workspace (workspace_id),
  INDEX idx_sso_enabled (enabled, workspace_id)
);
