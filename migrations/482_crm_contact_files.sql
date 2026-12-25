-- resumable
-- Lane K (2026-11-13): files that belong to a contact, not to a job or a deal (flag CRM_MOBILE_CONTACT_FILES). Bytes are stored once
-- by content in FILE_STORAGE_DIR (src/field/files.js), like deal files. Additive only.
CREATE TABLE IF NOT EXISTS crm_contact_files (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  filename VARCHAR(200) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  bytes INT NOT NULL,
  sha256 CHAR(64) NOT NULL,
  storage_key VARCHAR(160) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contact_files (workspace_id, project_id, contact_id, id)
);
