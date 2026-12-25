-- resumable
-- No public image links. Each derivative commits with the reviewed visit.
ALTER TABLE pm_field_notes ADD COLUMN IF NOT EXISTS visit_kind VARCHAR(16) NOT NULL DEFAULT 'walkthrough';

CREATE TABLE IF NOT EXISTS pm_field_note_photos (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  unit_id BIGINT NOT NULL,
  note_id BIGINT NOT NULL,
  area_key VARCHAR(20) NOT NULL,
  image_sha256 CHAR(64) NOT NULL,
  image_data MEDIUMBLOB NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_visit_image_once (workspace_id,project_id,note_id,image_sha256),
  INDEX pm_visit_photo_scope (workspace_id,project_id,property_id,unit_id,note_id)
) ENGINE=InnoDB;
