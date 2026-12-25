-- Website Builder WB-2 fixes (2026-12-20): per-site Agentic Editor chat log.
-- The editor chat was kept only in the page's DOM, so a reload wiped the
-- conversation. Messages now persist server-side, tied to the site, and the
-- editor renders the log on load in both shells. Number 904: next free on
-- the reconciled production tip 9244113 (files through 903_project_brand_kits).
CREATE TABLE IF NOT EXISTS wb_site_chat_messages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  site_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  role VARCHAR(10) NOT NULL DEFAULT 'user',
  body TEXT NOT NULL,
  seq_ref INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_wb_site_chat_scope (workspace_id, project_id, site_id, id)
) ENGINE=InnoDB;
