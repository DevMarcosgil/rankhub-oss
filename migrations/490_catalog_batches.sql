-- resumable
-- Item batches (CE-43). A named group of catalog items dropped together.
-- Favourites stay the column from migration 420. A batch can be saved from those favourites.
-- No prices are stored here.
CREATE TABLE IF NOT EXISTS field_catalog_batches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_catalog_batches (workspace_id, project_id, name)
);
CREATE TABLE IF NOT EXISTS field_catalog_batch_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  batch_id BIGINT NOT NULL,
  catalog_id BIGINT NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  INDEX idx_field_catalog_batch_items (workspace_id, project_id, batch_id, sort_order)
);
