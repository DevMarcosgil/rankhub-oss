-- resumable
-- 807_ui_library_shelf_pages.sql (App Shelf pages, 2026-12-14). The signed-in person's
-- custom home screens for the App Library: a JSON array of {name, apps:[registry ids]}
-- on the existing per-user prefs row (migration 534). NULL = never customized, the
-- app serves the default screens. Additive only; read/written by src/ui/library.js,
-- always scoped by workspace_id + user_id.
ALTER TABLE ui_library_prefs ADD COLUMN shelf_pages JSON NULL;
