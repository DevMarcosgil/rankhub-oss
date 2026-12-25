-- resumable
-- Per-user catalog favourites (CE-43). A star belongs to this user in this project.
-- field_catalog.favourite is left in place and is no longer written.
CREATE TABLE IF NOT EXISTS field_catalog_favourites (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  catalog_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_catalog_favourites (project_id, user_id, catalog_id),
  INDEX idx_field_catalog_favourites (workspace_id, project_id, user_id)
);
