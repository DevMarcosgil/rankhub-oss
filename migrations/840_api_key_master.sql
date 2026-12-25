-- Migration 840: the owner MASTER API/MCP key (Settings > API & MCP, 2026-12-15).
-- One flag on the existing api_keys table — no parallel key system. A master key is a
-- normal key row (same hash, scopes, spend cap, revocation) whose is_master=1 lets it act
-- in any workspace its creator owns (workspace_members role='owner', src/api/keys.js
-- ownedWorkspaces). Ownership is checked at every use; the flag alone grants nothing.
-- Additive + replay-safe (IF NOT EXISTS).
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS is_master TINYINT(1) NOT NULL DEFAULT 0;
