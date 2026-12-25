-- resumable
-- Lane L (CRM_MEDIA_PLUS, CRM_MEDIA_CONTACT_FILES, CRM_MEDIA_PRIVACY; all default off). Additive: new tables and nullable columns only.
--   crm_media_folders   a flat folder list per project for the media library (GHL-231). archived_at hides a folder; files in it go back to "No folder".
--   crm_media.folder_id which folder a file sits in (NULL = no folder).
--   crm_media_contacts  a library file linked to a contact, for the contact's Documents list (D-A1-057, D-A1-044).
--   crm_media_access    access history of share links: one row per page view or file download (D-A1-042). No IP address and no token is stored.
CREATE TABLE IF NOT EXISTS crm_media_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  INDEX idx_crm_media_folders (workspace_id, project_id, archived_at)
);
ALTER TABLE crm_media ADD COLUMN IF NOT EXISTS folder_id BIGINT NULL;
CREATE TABLE IF NOT EXISTS crm_media_contacts (
  media_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  linked_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (media_id, contact_id),
  INDEX idx_crm_media_contacts (workspace_id, project_id, contact_id)
);
CREATE TABLE IF NOT EXISTS crm_media_access (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  share_id BIGINT NOT NULL,
  media_id BIGINT NULL,
  event VARCHAR(12) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_media_access (workspace_id, project_id, share_id, created_at)
);
