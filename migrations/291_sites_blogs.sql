-- resumable
-- Blogs for native sites (GHL parity wave 2, lane 11). A blog is a site of kind=blog; its posts, categories and authors live here.
-- A post is public when its site is published AND (status=published, or status=scheduled and publish_at has passed): scheduled
-- posts go live by the clock with no worker. Only an owner or admin can publish or schedule; members write drafts.
--   body        plain text with a small markup (paragraphs, ## headings, - lists, > quotes, ![alt](https://image), **bold**, [text](https://link))
--   author_slug the address of the author's archive page (/blog/author/<slug>)
CREATE TABLE IF NOT EXISTS site_blog_categories (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  slug VARCHAR(60) NOT NULL,
  name VARCHAR(80) NOT NULL,
  description VARCHAR(300) NOT NULL DEFAULT '',
  UNIQUE KEY uq_site_blog_cat (site_id, slug),
  KEY ix_site_blog_cat_scope (workspace_id, project_id, site_id)
);

CREATE TABLE IF NOT EXISTS site_blog_posts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  slug VARCHAR(80) NOT NULL,
  title VARCHAR(200) NOT NULL,
  excerpt VARCHAR(400) NOT NULL DEFAULT '',
  body MEDIUMTEXT NULL,
  image_url VARCHAR(500) NOT NULL DEFAULT '',
  author_name VARCHAR(80) NOT NULL DEFAULT '',
  author_slug VARCHAR(60) NOT NULL DEFAULT '',
  category_id BIGINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  publish_at DATETIME(3) NULL,
  canonical_url VARCHAR(500) NOT NULL DEFAULT '',
  meta_title VARCHAR(120) NOT NULL DEFAULT '',
  meta_description VARCHAR(320) NOT NULL DEFAULT '',
  noindex TINYINT NOT NULL DEFAULT 0,
  source_url VARCHAR(500) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_blog_post (site_id, slug),
  KEY ix_site_blog_post_scope (workspace_id, project_id, site_id, status, publish_at),
  KEY ix_site_blog_post_author (site_id, author_slug),
  KEY ix_site_blog_post_cat (site_id, category_id)
);
