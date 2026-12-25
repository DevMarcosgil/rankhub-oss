CREATE TABLE IF NOT EXISTS va_auto_work_orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  job_id BIGINT UNSIGNED NOT NULL,
  proposal_id BIGINT UNSIGNED NOT NULL,
  signed_tier VARCHAR(16) NOT NULL,
  signed_total_cents INT NULL,
  schedule_hold_status VARCHAR(32) NOT NULL DEFAULT 'hold_requested',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_wo_ws_job (workspace_id, job_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_material_buy_lists (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  job_id BIGINT UNSIGNED NOT NULL,
  vendor_name VARCHAR(64) NOT NULL DEFAULT 'Lowes',
  items_json MEDIUMTEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_va_buy_ws_job (workspace_id, job_id)
) ENGINE=InnoDB;
