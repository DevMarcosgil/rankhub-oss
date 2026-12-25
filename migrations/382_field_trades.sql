-- resumable
-- Trades for insurance estimates (design docs/superpowers/specs/2026-11-11-rankhub-estimating-item-database-design.md, slice B).
-- One row is a name and an hourly rate in integer cents. hourly_rate_cents stays NULL until someone types a rate.
-- Nothing is seeded. Every read and write filters by workspace_id and project_id.
CREATE TABLE IF NOT EXISTS field_trades (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  hourly_rate_cents INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_trades_name (workspace_id, project_id, name),
  INDEX idx_field_trades_scope (workspace_id, project_id, id)
);
-- A line links to its trade by id, never by name. Scoped by workspace_id and project_id on every read and write.
-- Additive: one nullable column on the existing lines table. Old lines keep NULL until someone picks a trade.
ALTER TABLE field_estimate_items ADD COLUMN IF NOT EXISTS trade_id BIGINT NULL;
ALTER TABLE field_estimate_items ADD INDEX IF NOT EXISTS idx_field_estimate_items_trade (workspace_id, project_id, trade_id);
