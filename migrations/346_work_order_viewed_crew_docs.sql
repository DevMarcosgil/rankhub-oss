-- resumable
-- Roofr parity lane L4 (RX-w4-35, 39). Additive: one column and one table, nothing existing is rewritten.
--   field_work_orders.viewed_at   when the crew lead first opened the private link of a sent work order (the "Viewed" mark)
--   field_crew_documents          a crew's papers (insurance certificate, license ...): a name, where it is kept, an optional expiry day
ALTER TABLE field_work_orders ADD COLUMN viewed_at DATETIME(3) NULL;

CREATE TABLE IF NOT EXISTS field_crew_documents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  crew_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  reference VARCHAR(500) NOT NULL DEFAULT '',
  expires_on DATE NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_crew_documents (workspace_id, project_id, crew_id)
);
