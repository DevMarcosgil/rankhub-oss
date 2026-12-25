-- resumable
-- Photo and document folders inside a job (CE-32), plus a group link to a room, roof face, or line.
-- Existing document folders are left as they are. These columns stay NULL until someone files an item.
ALTER TABLE field_photos ADD COLUMN job_folder_id BIGINT NULL;
ALTER TABLE field_photos ADD COLUMN group_area_id BIGINT NULL;
ALTER TABLE field_photos ADD COLUMN group_item_id BIGINT NULL;
ALTER TABLE field_documents ADD COLUMN job_folder_id BIGINT NULL;
ALTER TABLE field_documents ADD COLUMN group_area_id BIGINT NULL;
ALTER TABLE field_documents ADD COLUMN group_item_id BIGINT NULL;
CREATE TABLE IF NOT EXISTS field_job_folders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_job_folders (workspace_id, project_id, job_id, name)
);
