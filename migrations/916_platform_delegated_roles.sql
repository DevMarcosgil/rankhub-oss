-- 916_platform_delegated_roles.sql (Two-console admin layer Phase 5, 2026-12-21)
-- Delegated platform roles (inventory P20; Marcos-approved design, Dec 20 2026,
-- Phase 5 authorized by his separate named word Dec 21 2026):
--   * platform_sessions.actor_role — the capacity the session was opened in:
--     'super' for a PLATFORM_ADMIN_USER_IDS operator, or the delegated role
--     ('user-admin') for a Phase 5 Platform User Admin's L1 read-only session.
--     Session resolution re-checks the matching authority on every request
--     (allowlist for 'super', the live env grant for a delegated role), so a
--     revoked or expired grant kills the session at the next request.
--   Role assignment itself is env-only (PLATFORM_USER_ADMIN_GRANTS /
--   PLATFORM_HELP_DESK_GRANTS / PLATFORM_AUDITOR_GRANTS, parsed in
--   src/config.js): there is no grants table and no in-app grant screen by
--   design — delegation stops at one level.
-- Additive + idempotent (the runner tolerates already-applied ADD COLUMN).

ALTER TABLE platform_sessions ADD COLUMN actor_role VARCHAR(20) NOT NULL DEFAULT 'super';
