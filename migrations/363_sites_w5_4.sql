-- resumable
-- GoHighLevel parity W5.4 (sites, site and blog analytics, QR codes, blog features). Additive and replay-safe: new tables, and new
-- columns with defaults; no existing row is rewritten. One ADD COLUMN per statement (the runner skips a column or key that already
-- exists). No CHARACTER SET / COLLATE. MySQL 8 and MariaDB 10.11.
--   site_events.channel / utm_* / country / region / city / browser   where a visit came from and what it used (D-A4-029, D-A4-030). No address is stored:
--                                                                     country, region and city are read from the edge's own request headers when it sends them
--   site_events.ref_id / post_id                                      the QR element or blog post an event belongs to (GHL-724, D-A4-058)
--   site_blog_posts.deleted_at                                        soft delete: Recently deleted lists it, Restore brings it back (D-A4-062)
--   site_blog_posts.featured / author_id                              the hero post of a blog; the author profile a post belongs to (D-A4-063, D-A4-061)
--   site_blog_posts.autosave_json / autosave_at                       the editor's timed auto-save, kept apart from what is live (D-A4-065)
--   site_blog_comments     reader comments, held for approval by default (D-A4-060)
--   site_blog_authors      author profiles: photo, alt text, bio, links (D-A4-061)
--   site_blog_feeds        the subscribe tag, smart list and RSS email campaign of one blog (D-A4-064)
--   site_ig_cache          the last Instagram media pulled for a project's feed widget (D-A4-019)
ALTER TABLE site_events ADD COLUMN channel VARCHAR(10) NOT NULL DEFAULT '';
ALTER TABLE site_events ADD COLUMN utm_source VARCHAR(60) NOT NULL DEFAULT '';
ALTER TABLE site_events ADD COLUMN utm_campaign VARCHAR(60) NOT NULL DEFAULT '';
ALTER TABLE site_events ADD COLUMN country CHAR(2) NOT NULL DEFAULT '';
ALTER TABLE site_events ADD COLUMN region VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE site_events ADD COLUMN city VARCHAR(60) NOT NULL DEFAULT '';
ALTER TABLE site_events ADD COLUMN browser VARCHAR(10) NOT NULL DEFAULT '';
ALTER TABLE site_events ADD COLUMN ref_id VARCHAR(12) NOT NULL DEFAULT '';
ALTER TABLE site_events ADD COLUMN post_id BIGINT NULL;
ALTER TABLE site_events ADD KEY ix_site_ev_post (workspace_id, project_id, post_id, kind, created_at);

ALTER TABLE site_blog_posts ADD COLUMN deleted_at DATETIME(3) NULL;
ALTER TABLE site_blog_posts ADD COLUMN featured TINYINT NOT NULL DEFAULT 0;
ALTER TABLE site_blog_posts ADD COLUMN author_id BIGINT NULL;
ALTER TABLE site_blog_posts ADD COLUMN autosave_json MEDIUMTEXT NULL;
ALTER TABLE site_blog_posts ADD COLUMN autosave_at DATETIME(3) NULL;

CREATE TABLE IF NOT EXISTS site_blog_comments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  post_id BIGINT NOT NULL,
  parent_id BIGINT NULL,
  author_name VARCHAR(80) NOT NULL,
  body VARCHAR(2000) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  is_staff TINYINT NOT NULL DEFAULT 0,
  visitor_hash CHAR(32) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_site_cmt_post (workspace_id, project_id, post_id, status, created_at),
  KEY ix_site_cmt_site (workspace_id, project_id, site_id, status)
);

CREATE TABLE IF NOT EXISTS site_blog_authors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  slug VARCHAR(60) NOT NULL,
  name VARCHAR(80) NOT NULL,
  bio VARCHAR(600) NOT NULL DEFAULT '',
  photo_url VARCHAR(500) NOT NULL DEFAULT '',
  photo_alt VARCHAR(160) NOT NULL DEFAULT '',
  links TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_blog_author (site_id, slug),
  KEY ix_site_blog_author_scope (workspace_id, project_id, site_id)
);

CREATE TABLE IF NOT EXISTS site_blog_feeds (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  tag VARCHAR(60) NOT NULL,
  list_id BIGINT NULL,
  rss_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_blog_feed (site_id)
);

CREATE TABLE IF NOT EXISTS site_ig_cache (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  media TEXT NULL,
  error VARCHAR(160) NOT NULL DEFAULT '',
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_ig_cache (workspace_id, project_id)
);
