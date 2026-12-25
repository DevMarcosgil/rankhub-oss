-- resumable
-- This intent precedes the provider call. A retry uses the same idempotency key.
-- Only identifiers are stored, never hosted payment links or card data.
CREATE TABLE IF NOT EXISTS billing_checkout_sessions (
  workspace_id INT NOT NULL,
  nonce CHAR(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  purpose VARCHAR(32) NOT NULL,
  plan VARCHAR(32) NULL,
  price_id VARCHAR(191) NULL,
  session_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  subscription_id VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'opening',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, nonce),
  UNIQUE KEY uq_checkout_session (session_id),
  INDEX idx_checkout_open (workspace_id, purpose, state)
) ENGINE=InnoDB;
