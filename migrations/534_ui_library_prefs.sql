-- resumable
-- 534_ui_library_prefs.sql (App Library Phase 1, 2026-11-30). One row per signed-in person:
-- which shell they use ('app' | 'classic'; NULL = no choice yet, the flag decides the default)
-- and their dock pins (a JSON array of app-registry ids, max 4 enforced in code). Additive
-- only; CREATE TABLE IF NOT EXISTS so a replay after a crash is safe. Read/written by
-- src/ui/library.js, always scoped by workspace_id + user_id.
CREATE TABLE IF NOT EXISTS ui_library_prefs (
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  view VARCHAR(10) NULL,
  dock JSON NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
);
