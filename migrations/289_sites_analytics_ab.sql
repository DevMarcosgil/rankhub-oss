-- resumable
-- Page analytics and split tests for native sites (lane 11). Events are RankHub's own log of its own pages: a view, a
-- click on a tracked button, a form lead, an order, a rating. No raw IP or user agent is kept; visitor_hash is an HMAC
-- of IP + user agent + day, so it counts distinct visitors within a day and cannot be turned back into a person.
--   variant      A is the page itself; B, C, D are rows in site_page_variants
--   kind         view | click | lead | order | rating | qr | popup | video
CREATE TABLE IF NOT EXISTS site_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  page_id BIGINT NULL,
  variant CHAR(1) NOT NULL DEFAULT 'A',
  kind VARCHAR(10) NOT NULL,
  visitor_hash CHAR(32) NOT NULL DEFAULT '',
  ref_host VARCHAR(120) NOT NULL DEFAULT '',
  device VARCHAR(8) NOT NULL DEFAULT 'desktop',
  value INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_site_ev_site (workspace_id, project_id, site_id, created_at),
  KEY ix_site_ev_page (page_id, kind, created_at)
);

-- One split test per page. goal is the event kind that counts as a win (lead, order, click).
CREATE TABLE IF NOT EXISTS site_ab_tests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  page_id BIGINT NOT NULL,
  goal VARCHAR(10) NOT NULL DEFAULT 'lead',
  status VARCHAR(10) NOT NULL DEFAULT 'running',
  winner CHAR(1) NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  ended_at DATETIME(3) NULL,
  UNIQUE KEY uq_site_ab_page (page_id),
  KEY ix_site_ab_scope (workspace_id, project_id, site_id)
);

CREATE TABLE IF NOT EXISTS site_page_variants (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  page_id BIGINT NOT NULL,
  variant CHAR(1) NOT NULL,
  content MEDIUMTEXT NULL,
  published_content MEDIUMTEXT NULL,
  weight SMALLINT NOT NULL DEFAULT 50,
  UNIQUE KEY uq_site_variant (page_id, variant),
  KEY ix_site_variant_scope (workspace_id, project_id, site_id)
);
