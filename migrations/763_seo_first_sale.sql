-- resumable
-- Approval binds the selected form to this draft. The form and its submissions
-- remain independently managed in CRM, even if a version is restored.
ALTER TABLE seo_launch_versions ADD COLUMN lead_form_id BIGINT NULL;
ALTER TABLE seo_launch_versions ADD COLUMN draft_form_id BIGINT NULL;

CREATE TABLE IF NOT EXISTS seo_launch_observations (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  query_text VARCHAR(240) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  observed_on DATE NOT NULL,
  source VARCHAR(500) NOT NULL,
  volume INT UNSIGNED NULL,
  note VARCHAR(350) NOT NULL DEFAULT '',
  author_id INT NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, query_text)
) ENGINE=InnoDB;
