-- resumable
-- Append-only property dimensions for a posted Books journal. Property 0 is the management company.
CREATE TABLE IF NOT EXISTS pm_ledger_reviews (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  journal_id BIGINT NOT NULL,
  revision INT NOT NULL,
  reason VARCHAR(220) NOT NULL,
  assigned_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY pm_ledger_revision (workspace_id,project_id,journal_id,revision)
) ENGINE=InnoDB;
CREATE TABLE IF NOT EXISTS pm_ledger_dimensions (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  review_id BIGINT NOT NULL,
  line_id BIGINT NOT NULL,
  property_id BIGINT NOT NULL,
  PRIMARY KEY (workspace_id,project_id,review_id,line_id),
  KEY pm_ledger_building (workspace_id,project_id,property_id,line_id)
) ENGINE=InnoDB;
