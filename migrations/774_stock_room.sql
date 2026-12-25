-- resumable
-- Planner-only supplier terms, external order references and audit details.
-- Quantities remain in ros_supply_items and use integer thousandths.
CREATE TABLE IF NOT EXISTS ros_supply_sources (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  supply_id BIGINT NOT NULL,
  supplier VARCHAR(100) NOT NULL,
  supplier_sku VARCHAR(64) NOT NULL,
  unit_cost_cents BIGINT NOT NULL,
  lead_days INT NOT NULL,
  review_days INT NOT NULL,
  pack_milli BIGINT NOT NULL,
  minimum_order_milli BIGINT NOT NULL,
  PRIMARY KEY (workspace_id,project_id,supply_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_supply_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  supply_id BIGINT NOT NULL,
  supplier VARCHAR(100) NOT NULL,
  supplier_sku VARCHAR(64) NOT NULL,
  unit_cost_cents BIGINT NOT NULL,
  quantity_milli BIGINT NOT NULL,
  received_milli BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(16) NOT NULL,
  reference VARCHAR(100) NULL,
  ordered_on DATE NULL,
  expected_on DATE NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_supply_order_line (workspace_id,project_id,supply_id,supplier,reference),
  INDEX idx_supply_status (workspace_id,project_id,status,id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_supply_journal (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  revision BIGINT NOT NULL,
  order_id BIGINT NULL,
  detail VARCHAR(400) NOT NULL,
  receipt_ref VARCHAR(100) NULL,
  received_on DATE NULL,
  quantity_milli BIGINT NULL,
  cost_cents BIGINT NULL,
  PRIMARY KEY (workspace_id,project_id,revision),
  UNIQUE KEY uq_receipt_ref (workspace_id,project_id,order_id,receipt_ref)
) ENGINE=InnoDB;
