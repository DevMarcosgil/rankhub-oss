-- resumable
CREATE TABLE IF NOT EXISTS field_order_conversions (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  order_id BIGINT NOT NULL,
  request_key CHAR(36) NOT NULL,
  target VARCHAR(12) NOT NULL,
  target_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, order_id, request_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
