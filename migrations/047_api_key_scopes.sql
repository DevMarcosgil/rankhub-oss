-- One key system (2026-10-02). Keys minted by the API v1 settings page before scopes existed (created_by set,
-- scopes NULL) acted as their user with the user's full role; keep that, capped by the role at use (security.can).
-- Pre-API legacy keys (created_by NULL) stay NULL, which parseScopes reads as read-only.
UPDATE api_keys SET scopes = JSON_ARRAY('read', 'run', 'write', 'publish') WHERE scopes IS NULL AND created_by IS NOT NULL;
