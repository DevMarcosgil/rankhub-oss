CREATE TABLE IF NOT EXISTS va_interior_catalog_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  item_key VARCHAR(64) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  label VARCHAR(160) NOT NULL,
  unit VARCHAR(24) NOT NULL,
  supports_both_sides TINYINT(1) NOT NULL DEFAULT 0,
  manual_tape_measurement TINYINT(1) NOT NULL DEFAULT 1,
  unit_cost_cents INT NULL,
  pack_size INT NOT NULL DEFAULT 1,
  lowes_sku VARCHAR(64) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_va_int_cat_ws_key (workspace_id, item_key)
) ENGINE=InnoDB;
