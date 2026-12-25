-- resumable
-- Our own job forms (CE-33). A person builds a blank form and fills it on a job.
-- No carrier form is stored or copied. Answers are whatever was typed.
CREATE TABLE IF NOT EXISTS field_form_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_form_templates (workspace_id, project_id, name)
);
CREATE TABLE IF NOT EXISTS field_form_fields (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  template_id BIGINT NOT NULL,
  label VARCHAR(120) NOT NULL,
  kind VARCHAR(12) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  INDEX idx_field_form_fields (workspace_id, project_id, template_id, sort_order)
);
CREATE TABLE IF NOT EXISTS field_form_fills (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  template_id BIGINT NOT NULL,
  answers JSON NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_form_fills (workspace_id, project_id, job_id, template_id)
);
