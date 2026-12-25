-- resumable
-- GoHighLevel parity W9.3 (GHL-750 number pools and dynamic number insertion). Additive: one column, one index, one table.
--   crm_number_pools.dni_key_hash  SHA-256 of the pool's website snippet key (the key itself is shown once and never stored).
--   crm_number_visits              one row per visitor who was shown a pool number: which number, the visitor (hashed with the
--                                  workspace id, never the raw id), the keyword and source the page passed in, and the page path.
-- Nothing here calls a carrier. Rows are written only by the public snippet endpoint when CRM_PHONE_DNI=1.
ALTER TABLE crm_number_pools ADD COLUMN dni_key_hash CHAR(64) NULL;
ALTER TABLE crm_number_pools ADD UNIQUE KEY uq_crm_number_pools_dni (dni_key_hash);
CREATE TABLE IF NOT EXISTS crm_number_visits (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  pool_id BIGINT NOT NULL,
  number_id BIGINT NOT NULL,
  visitor_hash CHAR(64) NOT NULL,
  keyword VARCHAR(80) NOT NULL DEFAULT '',
  source VARCHAR(40) NOT NULL DEFAULT '',
  page VARCHAR(200) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_number_visits (workspace_id, project_id, created_at),
  INDEX idx_crm_number_visits_pool (workspace_id, project_id, pool_id),
  INDEX idx_crm_number_visits_dedupe (workspace_id, project_id, pool_id, created_at)
);
