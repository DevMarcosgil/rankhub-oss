-- G-06 Research-query content engine (2026-12-27): the owner review queue for generated
-- FAQ / cost / "what happens next" pages. A row is a DRAFT forever until the owner approves
-- it, and approval only materializes an UNPUBLISHED native site page (site_pages.content with
-- published_content NULL) — the engine has no publish path at all; putting a page live stays
-- with the existing site publish flow (owner/admin, sites store).
-- Additive and idempotent; MariaDB 10.11 compatible.
CREATE TABLE IF NOT EXISTS content_engine_pages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'faq',
  topic VARCHAR(300) NOT NULL DEFAULT '',
  target_query VARCHAR(300) NOT NULL DEFAULT '',
  query_class VARCHAR(16) NOT NULL DEFAULT 'informational',
  slug VARCHAR(80) NOT NULL DEFAULT '',
  title VARCHAR(200) NOT NULL DEFAULT '',
  excerpt VARCHAR(400) NOT NULL DEFAULT '',
  body_md MEDIUMTEXT NULL,
  meta_title VARCHAR(200) NOT NULL DEFAULT '',
  meta_description VARCHAR(320) NOT NULL DEFAULT '',
  source_doc_ids JSON NULL,
  source_summary VARCHAR(500) NOT NULL DEFAULT '',
  guard_report JSON NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  site_id BIGINT NULL,
  site_page_id BIGINT NULL,
  created_by BIGINT NULL,
  reviewed_by BIGINT NULL,
  reviewed_at DATETIME(3) NULL,
  review_note VARCHAR(300) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_ce_pages_queue (workspace_id, project_id, status, id),
  INDEX idx_ce_pages_slug (workspace_id, project_id, slug)
);
