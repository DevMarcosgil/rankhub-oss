-- resumable
-- Several floor plans and roof plans on one estimate, and a named shape the whole project can reuse (S9).
-- The unique key on (estimate_id, kind) goes, so a second plan of the same kind can be stored. Existing rows stay;
-- their name is blank and the page shows them as "Floor plan" or "Roof plan". No column or table is dropped or renamed.
-- One ADD COLUMN per statement. The index drop is guarded so a replay is safe.
ALTER TABLE field_estimate_sketches ADD COLUMN name VARCHAR(120) NOT NULL DEFAULT '';
SET @rh_sql = IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'field_estimate_sketches' AND INDEX_NAME = 'uq_field_estimate_sketch') > 0, 'ALTER TABLE field_estimate_sketches DROP INDEX uq_field_estimate_sketch', 'SELECT 1');
PREPARE rh_stmt FROM @rh_sql;
EXECUTE rh_stmt;
DEALLOCATE PREPARE rh_stmt;
CREATE INDEX idx_field_estimate_sketches_kind ON field_estimate_sketches (workspace_id, project_id, estimate_id, kind);
CREATE TABLE IF NOT EXISTS field_saved_shapes (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind ENUM('floor','roof') NOT NULL,
  data JSON NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_saved_shapes (workspace_id, project_id, kind, name)
);
