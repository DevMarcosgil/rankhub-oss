-- KW Wave 1 F3 (Dec 24, 2026): per-contact AI summaries.
-- One row per generation; the newest row for a contact is the current
-- summary and older rows are kept as history. source_counts records how
-- many records of each kind the summary was built from, so the panel can
-- say what it rests on. Additive + idempotent.
CREATE TABLE IF NOT EXISTS crm_contact_summaries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  body TEXT NOT NULL,
  source_counts JSON NULL,
  model VARCHAR(80) NOT NULL DEFAULT '',
  generated_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contact_summaries_latest (workspace_id, project_id, contact_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
