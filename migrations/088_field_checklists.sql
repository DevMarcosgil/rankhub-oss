-- resumable
-- Checklists (2026-10-03): CompanyCam-style per-job to-do lists. A template is a reusable list of steps owned by a
-- project; adding a checklist to a job copies the template's items at that moment (a later template edit never
-- changes a job's list). Items are checked off one at a time with who and when; every change lands in field_log.
-- field_checklist_items.id is stable: the camera lane points field_photos.checklist_item_id at it later, and
-- required_photo_stage says which photo stage an item wants (no behaviour yet beyond storing and copying it).
CREATE TABLE IF NOT EXISTS field_checklist_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_checklist_templates_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS field_checklist_template_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  template_id BIGINT NOT NULL,
  position INT NOT NULL,
  text VARCHAR(255) NOT NULL,
  required_photo_stage ENUM('before','during','after','damage','materials','other') NULL,
  INDEX idx_field_checklist_template_items_tpl (template_id, position)
);
CREATE TABLE IF NOT EXISTS field_checklists (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  template_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_checklists_job (job_id, id),
  INDEX idx_field_checklists_scope (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS field_checklist_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  checklist_id BIGINT NOT NULL,
  position INT NOT NULL,
  text VARCHAR(255) NOT NULL,
  done TINYINT(1) NOT NULL DEFAULT 0,
  done_by INT NULL,
  done_at DATETIME(3) NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  required_photo_stage ENUM('before','during','after','damage','materials','other') NULL,
  INDEX idx_field_checklist_items_list (checklist_id, position)
);
