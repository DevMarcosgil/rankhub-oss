-- resumable
-- Lane L (CRM_QR_PLUS, D-A4-090): folders for QR codes. A code with folder_id NULL is in no folder. Folders are never deleted, only archived.
CREATE TABLE IF NOT EXISTS crm_qr_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  INDEX idx_crm_qr_folders (workspace_id, project_id, archived_at)
);
ALTER TABLE crm_qr_codes ADD COLUMN IF NOT EXISTS folder_id BIGINT NULL;
