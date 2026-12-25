-- App Factory server-side work records (Phase 6.1 follow-up, Dec 24, 2026).
-- Phase 6.1 read/wrote the Idea to Launch app's own SQLite file via
-- FACTORY_DB_PATH — but that file lives on the Muse VM while production
-- runs on Hostinger, so in production the apps/factory tool could only
-- answer an honest `needs` state. These tables are the same records
-- (ideas / specs / board items, the app's own shapes) in the production
-- database, scoped by workspace_id + project_id like every other table.
-- The file store remains for hosts that explicitly configure
-- FACTORY_DB_PATH (it wins when set); with it unset the tool uses these
-- tables. source_id preserves the app.db row id for imported rows; the
-- UNIQUE key per scope makes the one-shot import
-- (scripts/import-factory-board.mjs) idempotent. Additive + idempotent.
CREATE TABLE IF NOT EXISTS factory_ideas (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source_id BIGINT NULL,
  title VARCHAR(1000) NOT NULL,
  pitch TEXT NOT NULL,
  stage VARCHAR(40) NOT NULL DEFAULT 'explore',
  notes TEXT NOT NULL,
  campaign_id BIGINT UNSIGNED NULL,
  sort INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY factory_idea_source (workspace_id, project_id, source_id),
  KEY factory_idea_scope (workspace_id, project_id, sort, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS factory_specs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source_id BIGINT NULL,
  title VARCHAR(255) NOT NULL,
  content MEDIUMTEXT NOT NULL,
  idea_id BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY factory_spec_source (workspace_id, project_id, source_id),
  KEY factory_spec_scope (workspace_id, project_id, id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS factory_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source_id BIGINT NULL,
  kind VARCHAR(40) NOT NULL,
  title VARCHAR(255) NOT NULL,
  body TEXT NOT NULL,
  status VARCHAR(40) NOT NULL DEFAULT 'todo',
  sort INT NOT NULL DEFAULT 0,
  meta TEXT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY factory_item_source (workspace_id, project_id, source_id),
  KEY factory_item_scope (workspace_id, project_id, kind, sort, id)
) ENGINE=InnoDB;
