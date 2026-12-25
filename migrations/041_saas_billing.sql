-- Billing events and spend reservations are durable application records.
ALTER TABLE usage_ledger MODIFY cost_usd DECIMAL(14,6) NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS billing_mutex (id INT PRIMARY KEY);
INSERT IGNORE INTO billing_mutex (id) VALUES (1);

CREATE TABLE IF NOT EXISTS billing_accounts (
  provider VARCHAR(32) NOT NULL,
  customer_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  workspace_id INT NOT NULL,
  active_subscription_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  last_event_at DATETIME(3) NULL,
  PRIMARY KEY (provider, customer_id),
  UNIQUE KEY uq_billing_workspace (provider, workspace_id)
);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  provider VARCHAR(32) NOT NULL,
  subscription_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  customer_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  workspace_id INT NOT NULL,
  plan VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL,
  current_period_end DATETIME(3) NULL,
  last_event_at DATETIME(3) NOT NULL,
  last_event_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (provider, subscription_id),
  INDEX idx_billing_sub_workspace (workspace_id)
);

CREATE TABLE IF NOT EXISTS billing_events (
  provider VARCHAR(32) NOT NULL,
  event_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  payload JSON NOT NULL,
  status VARCHAR(32) NOT NULL,
  workspace_id INT NULL,
  result JSON NULL,
  occurred_at DATETIME(3) NOT NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at DATETIME NULL,
  PRIMARY KEY (provider, event_id),
  INDEX idx_billing_event_workspace (workspace_id, received_at)
);

CREATE TABLE IF NOT EXISTS budget_locks (lock_key VARCHAR(96) PRIMARY KEY);

CREATE TABLE IF NOT EXISTS spend_reservations (
  id CHAR(36) PRIMARY KEY,
  workspace_id INT NOT NULL,
  provider VARCHAR(32) NOT NULL,
  endpoint VARCHAR(191) NOT NULL,
  idempotency_key CHAR(64) NOT NULL UNIQUE,
  dedupe_key CHAR(64) NULL,
  estimated_usd DECIMAL(14,6) NOT NULL,
  actual_usd DECIMAL(14,6) NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'reserved',
  note VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  review_after DATETIME NOT NULL,
  INDEX idx_spend_ws_state (workspace_id, state, created_at),
  INDEX idx_spend_dedupe (workspace_id, provider, dedupe_key, state),
  INDEX idx_spend_state (state, created_at)
);

-- Separate provenance keeps legacy usage consumers working without ALTER races.
CREATE TABLE IF NOT EXISTS usage_provenance (
  ledger_id BIGINT PRIMARY KEY,
  reservation_id CHAR(36) NULL UNIQUE,
  provider VARCHAR(32) NOT NULL,
  source_cost_usd DECIMAL(14,6) NOT NULL DEFAULT 0,
  source_fetched_at DATETIME(3) NULL,
  cache_key CHAR(64) NULL
);
