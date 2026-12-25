-- resumable
-- Lane E (2026-11-13, D-A3-064): a link between two custom records (a Property record and a Showing record, say). One row per pair;
-- record_a < record_b so a pair is stored once. Written only by the Associate records step when CRM_WORKFLOW_RECORD_LINKS=1. Additive.
CREATE TABLE IF NOT EXISTS crm_record_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  record_a BIGINT NOT NULL,
  record_b BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_record_link (project_id, record_a, record_b),
  INDEX idx_crm_record_links_b (workspace_id, project_id, record_b)
);
