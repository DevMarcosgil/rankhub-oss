-- resumable
-- Native sites (GHL parity wave 2, lane 11, 2026-10-19): funnels, websites, blogs, stores and webinar funnels share
-- one container table (site_sites.kind) and one page table. Pages are JSON (sections > columns > elements) rendered on the
-- server (src/sites/blocks.js); nothing is stored as HTML. `content` is the draft being edited; `published_content` is the
-- copy the public sees, set only when an admin presses Publish, so nothing goes live by editing.
-- Replay-safe: CREATE TABLE IF NOT EXISTS only. No CHARACTER SET / COLLATE (test/schema.collation.test.js).
--   kind         website | funnel | blog | store | webinar
--   slug         globally unique: the public address is /site/<slug>/<page slug>
--   settings     JSON: nav menu, theme, footer, meta tags, custom code (admin only), white-label flag
--   share_hash   sha256 of the draft-preview share token (the token itself is shown once)
CREATE TABLE IF NOT EXISTS site_sites (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'website',
  name VARCHAR(160) NOT NULL,
  slug VARCHAR(60) NOT NULL,
  folder VARCHAR(80) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  settings MEDIUMTEXT NULL,
  published_settings MEDIUMTEXT NULL,
  template_key VARCHAR(40) NOT NULL DEFAULT '',
  share_hash CHAR(64) NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  published_at DATETIME(3) NULL,
  archived_at DATETIME(3) NULL,
  UNIQUE KEY uq_site_slug (slug),
  KEY ix_site_scope (workspace_id, project_id, kind, archived_at)
);

-- step_kind: page | optin | sales | order | upsell | thanks | webinar_reg | webinar_room | webinar_replay
CREATE TABLE IF NOT EXISTS site_pages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  slug VARCHAR(60) NOT NULL,
  title VARCHAR(160) NOT NULL,
  step_kind VARCHAR(16) NOT NULL DEFAULT 'page',
  position INT NOT NULL DEFAULT 0,
  content MEDIUMTEXT NULL,
  published_content MEDIUMTEXT NULL,
  published_title VARCHAR(160) NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_page_slug (site_id, slug),
  KEY ix_site_page_scope (workspace_id, project_id, site_id, position)
);

-- Saved sections. kind=global: pages point at it and every page shows the latest copy. kind=saved: copied into a page
-- when inserted. workspace_wide=1 makes it available to every project of the workspace (universal).
CREATE TABLE IF NOT EXISTS site_saved_sections (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'saved',
  workspace_wide TINYINT NOT NULL DEFAULT 0,
  content MEDIUMTEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  KEY ix_site_saved_scope (workspace_id, project_id, archived_at)
);
