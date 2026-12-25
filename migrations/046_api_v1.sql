-- API v1 + MCP (2026-10-02). API keys become per user: a key acts as the user who created it (created_by; NULL =
-- legacy key, acts as the workspace owner), can be revoked or expire without deleting the audit row, and carries
-- its own rate limit. scopes/created_by/expires_at/revoked_at use the SaaS branch's names and types
-- (040_saas_accounts.sql) on purpose: whichever migration runs second finds them present, and the runner skips a
-- duplicate column or index (src/db.js), so both orders end in the same table.
ALTER TABLE api_keys ADD COLUMN scopes JSON NULL;
ALTER TABLE api_keys ADD COLUMN created_by INT NULL;
ALTER TABLE api_keys ADD COLUMN expires_at DATETIME NULL;
ALTER TABLE api_keys ADD COLUMN revoked_at DATETIME NULL;
ALTER TABLE api_keys ADD COLUMN rate_per_min INT NOT NULL DEFAULT 60;
ALTER TABLE api_keys ADD COLUMN last_used_via VARCHAR(8) NULL;
CREATE INDEX idx_apikeys_hash ON api_keys (key_hash);
