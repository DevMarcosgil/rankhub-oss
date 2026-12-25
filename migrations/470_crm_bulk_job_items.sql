-- resumable
-- GHL parity W4.7 lane H (D-A3-096): one row per contact of a bulk job, so a paced job survives a restart and shows who is left.
CREATE TABLE IF NOT EXISTS crm_bulk_job_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending',
  reason VARCHAR(200) NOT NULL DEFAULT '',
  processed_at DATETIME(3) NULL,
  INDEX idx_crm_bulk_job_items (job_id, status, id),
  INDEX idx_crm_bulk_job_items_ws (workspace_id, project_id, job_id)
);
