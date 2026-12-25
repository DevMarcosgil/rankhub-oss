-- 528 (2026-11-30): Directory Tracker (SEO > Directory Tracker). One row per directory per project:
-- where the listing stands in the work queue (not_started -> filled -> submitted -> live, or
-- blocked with the reason), the live listing URL once there is one, and free notes. The catalog
-- itself is code (src/seo/directories.js, built on the citation catalog); only the per-project
-- state is stored. Tracking only — nothing here submits anything to a directory. Additive +
-- idempotent, like every migration.
CREATE TABLE IF NOT EXISTS directory_tracker (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'not_started',
  listing_url VARCHAR(500) NULL,
  blocked_reason VARCHAR(255) NULL,
  notes TEXT NULL,
  status_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_directory_tracker (project_id, domain),
  KEY idx_directory_tracker_ws (workspace_id, project_id)
);
