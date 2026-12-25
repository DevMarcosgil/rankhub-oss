-- 110_ui_mode_timezone.sql — Simple / Advanced mode per user; workspace time zone for human timestamps.
-- Spec: docs/superpowers/specs/2026-10-04-simple-mode-seo-home-design.md §1-2. UX lane range 110-119.
ALTER TABLE users ADD COLUMN ui_mode VARCHAR(8) NOT NULL DEFAULT 'simple';
ALTER TABLE workspaces ADD COLUMN timezone VARCHAR(48) NOT NULL DEFAULT 'America/New_York';
-- Staff already trained on the Semrush/GHL shell keep it.
UPDATE users u JOIN workspaces w ON w.id = u.workspace_id SET u.ui_mode = 'advanced' WHERE w.plan = 'internal';
