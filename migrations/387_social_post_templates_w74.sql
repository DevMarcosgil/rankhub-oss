-- resumable
-- GoHighLevel parity W7.4 (D-A5-029, social post template library). Additive and replay-safe: CREATE TABLE IF NOT EXISTS
-- only, no data statements, no CHARACTER SET / COLLATE (test/schema.collation.test.js).
-- social_post_templates: a saved post (text, title, link, networks) that a new compose can start from. A template is never
-- scheduled by itself; starting from one only fills the composer, and the normal publish gate applies to what is then saved.
CREATE TABLE IF NOT EXISTS social_post_templates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  body TEXT NOT NULL,
  title VARCHAR(120) NULL,
  link VARCHAR(1000) NULL,
  channels VARCHAR(255) NULL,
  created_by INT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL,
  UNIQUE KEY uq_social_post_template_name (project_id, name),
  KEY ix_social_post_template_scope (workspace_id, project_id)
);
