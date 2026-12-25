-- 581 (2026-11-30): SEO Fix-it (SEO > SEO Optimizer, behind SEO_FIXIT=1, default off). One row per
-- optimizer queue action per project: the queue itself is computed per page load from Search Console
-- + the latest crawl and is not persisted, so this register keys each action by a stable fingerprint
-- (project + action type + page + query + fix digest) and carries its executable state across loads.
-- States: proposed -> applying -> applied_verified (the change read back from the live site) /
-- applied_unverified (part of the change read back; the row's detail says exactly what did not) /
-- failed (WordPress definitively refused; nothing was created, retry is safe) / uncertain (outcome
-- unknown; never auto-retried) / draft_only (no delivery channel exists for this fix type yet; the
-- row's detail carries the reason). Nothing here publishes anything: content fixes land as WordPress
-- drafts, title/meta and internal-link fixes edit the existing post/page in place, and every applied
-- state is set only after a read-back from the site itself (src/seo/fixit.js).
-- Number: 534 is App Library PR #657, 535-559 are reserved for GHL R3, 560-579 for GHL R4 and 580 is
-- the App Library overflow head, so 581 is the next genuinely free number. Additive + idempotent.
CREATE TABLE IF NOT EXISTS seo_fix_actions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  fingerprint CHAR(64) NOT NULL,
  action_type VARCHAR(40) NOT NULL DEFAULT '',
  kind VARCHAR(40) NOT NULL DEFAULT '',
  channel VARCHAR(32) NOT NULL DEFAULT 'draft-only',
  page_url VARCHAR(512) NOT NULL DEFAULT '',
  title VARCHAR(300) NOT NULL DEFAULT '',
  payload JSON NULL,
  state VARCHAR(24) NOT NULL DEFAULT 'proposed',
  external_id VARCHAR(64) NULL,
  detail VARCHAR(500) NULL,
  created_by INT NULL,
  applied_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_seo_fix_fp (workspace_id, project_id, fingerprint),
  KEY idx_seo_fix_scope (workspace_id, project_id, state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
