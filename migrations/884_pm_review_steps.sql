-- resumable
-- Existing checks and decisions remain readable. New checks seal the name and evidence.
ALTER TABLE pm_name_reviews ADD COLUMN IF NOT EXISTS subject_key CHAR(64) DEFAULT NULL;
ALTER TABLE pm_name_reviews ADD COLUMN IF NOT EXISTS review_note_sealed TEXT DEFAULT NULL;

CREATE TABLE IF NOT EXISTS pm_review_steps (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  review_id BIGINT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  kind VARCHAR(18) NOT NULL,
  due_on DATE DEFAULT NULL,
  source_date DATE DEFAULT NULL,
  result_key VARCHAR(24) DEFAULT NULL,
  detail_sealed MEDIUMTEXT NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,property_id,review_id,revision)
) ENGINE=InnoDB;
