-- resumable
-- Assemblies (CE-42). A short questionnaire that expands into lines.
-- Answers and quantities are typed. No price is stored.
CREATE TABLE IF NOT EXISTS field_assemblies (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_assemblies (workspace_id, project_id, name)
);
CREATE TABLE IF NOT EXISTS field_assembly_questions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  assembly_id BIGINT NOT NULL,
  prompt VARCHAR(200) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  INDEX idx_field_assembly_questions (workspace_id, project_id, assembly_id, sort_order)
);
CREATE TABLE IF NOT EXISTS field_assembly_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  assembly_id BIGINT NOT NULL,
  description VARCHAR(300) NOT NULL,
  question_id BIGINT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  INDEX idx_field_assembly_lines (workspace_id, project_id, assembly_id, sort_order)
);
