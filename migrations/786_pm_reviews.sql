-- resumable
-- A comparison is evidence of the data a reviewer saw. It never changes eligibility.
CREATE TABLE IF NOT EXISTS pm_name_reviews (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  subject_name VARCHAR(180) NOT NULL,
  source_date DATE NOT NULL,
  evidence_json MEDIUMTEXT NOT NULL,
  checked_by INT NOT NULL,
  checked_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  decision VARCHAR(24) DEFAULT NULL,
  reason VARCHAR(800) DEFAULT NULL,
  reviewed_by INT DEFAULT NULL,
  reviewed_at DATETIME(3) DEFAULT NULL,
  KEY pm_review_queue (workspace_id,project_id,property_id,id)
) ENGINE=InnoDB;
