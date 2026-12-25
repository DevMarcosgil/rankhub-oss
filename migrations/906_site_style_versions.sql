-- 904_site_style_versions.sql (SITE_LIVE_EDIT, 2026-12-20). Additive only.
-- One row per live-edit write (theme / css / feature / rollback) against a native site's DRAFT
-- settings: the full draft settings snapshot AFTER the write, who made it, and a short summary.
-- Page content already has site_page_versions; site settings had no history at all, and rollback
-- needs the exact prior settings, so the version store cannot reuse the page table.
CREATE TABLE IF NOT EXISTS site_style_versions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  site_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(16) NOT NULL,
  summary VARCHAR(255) NOT NULL DEFAULT '',
  settings MEDIUMTEXT NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_ssv_site (workspace_id, project_id, site_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
