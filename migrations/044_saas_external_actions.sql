-- A durable receipt for a customer-requested WordPress draft. A timeout may
-- mean WordPress accepted it: retain the claim until an operator reconciles it.
CREATE TABLE IF NOT EXISTS external_actions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  action_id BIGINT NOT NULL,
  provider VARCHAR(32) NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'submitting',
  external_id VARCHAR(191) NULL,
  detail VARCHAR(500) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_external_action (workspace_id, action_id, provider)
);
