-- Migration 592: PlanHub / BuildingConnected Pre-Award Sub-Bidding (M1-M8)
-- Target: MariaDB 11.8+ (idempotent; renumber to next free slot on main)

CREATE TABLE IF NOT EXISTS bid_packages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(255) NOT NULL,
  trade VARCHAR(120) NOT NULL,
  scope_summary TEXT NULL,
  due_at DATETIME(3) NULL,
  status ENUM('draft','open','leveling','awarded','closed') NOT NULL DEFAULT 'draft',
  awarded_quote_id BIGINT UNSIGNED NULL,
  field_job_id BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_bid_pkg_proj_status (workspace_id, project_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bid_invitations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  package_id BIGINT UNSIGNED NOT NULL,
  subcontractor_name VARCHAR(255) NOT NULL,
  subcontractor_email VARCHAR(255) NOT NULL,
  trade VARCHAR(120) NOT NULL,
  status ENUM('draft','queued','sent','viewed','bidding','declined','submitted') NOT NULL DEFAULT 'draft',
  sent_at DATETIME(3) NULL,
  viewed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_bid_inv_pkg (workspace_id, package_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bid_plan_documents (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  package_id BIGINT UNSIGNED NOT NULL,
  doc_name VARCHAR(255) NOT NULL,
  version_no INT UNSIGNED NOT NULL DEFAULT 1,
  is_addendum TINYINT(1) NOT NULL DEFAULT 0,
  sha256 CHAR(64) NOT NULL,
  file_url VARCHAR(512) NOT NULL,
  uploaded_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_bid_doc_pkg (workspace_id, package_id, version_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bid_sub_quotes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  package_id BIGINT UNSIGNED NOT NULL,
  invitation_id BIGINT UNSIGNED NULL,
  subcontractor_name VARCHAR(255) NOT NULL,
  base_amount_cents BIGINT NOT NULL,
  line_items JSON NOT NULL,
  exclusions JSON NULL,
  leveling_adjustments JSON NULL,
  leveled_amount_cents BIGINT NULL,
  status ENUM('received','leveled','shortlisted','awarded','rejected') NOT NULL DEFAULT 'received',
  submitted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_bid_quote_pkg (workspace_id, package_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
