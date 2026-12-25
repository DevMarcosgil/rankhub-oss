-- resumable
-- PR #97 review fixes for migration 109 (JobNimbus batch 6), 2026-10-05. No new tables, so no ENGINE clause; the
-- 109 tables keep the server default (InnoDB, utf8mb4). Every statement is safe to replay.
--
-- 1. Branding logo: field_workspace_kv.v was TEXT (64 KB), but a logo is a data URL of up to 200 KB of image
--    (about 270 KB of base64), so saving one failed with a 500. MEDIUMTEXT holds 16 MB; src/field/settings.js
--    still caps the image at 200 KB and refuses anything larger with a 400.
ALTER TABLE field_workspace_kv MODIFY v MEDIUMTEXT NULL;

-- 2. Home workspace. users.workspace_id is the ACTIVE workspace (the switcher moves it), so it cannot say who owns
--    the login. home_workspace_id is where the login was created: only that workspace's owner/admin may deactivate
--    the login itself (users.deactivated_at); an admin of any other workspace only removes the membership there.
--    NULL reads as workspace_id (src/field/team.js), so rows written before this column need no backfill to work,
--    but every current user is backfilled anyway (no switch has happened before 109 ships).
ALTER TABLE users ADD COLUMN home_workspace_id INT NULL;
UPDATE users SET home_workspace_id = workspace_id WHERE home_workspace_id IS NULL;

-- 3. Membership rows for anyone created after 109's seed and before the code that writes them (idempotent).
INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) SELECT id, workspace_id, role FROM users WHERE deactivated_at IS NULL;
