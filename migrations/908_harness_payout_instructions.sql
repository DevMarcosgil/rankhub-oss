-- 907_harness_payout_instructions.sql (HARNESS_MONEY_OUT, Stage 7). Additive only.
-- Money-out instructions: the record of an intended payment out of the
-- business (payee, amount, method, due date, job) with its approval state.
-- v1 wires NO payment rail: rail_state stays 'not_connected' and execution
-- refuses — an approved instruction waits at approved_ready until a real
-- rail (Stripe Connect / bank) is connected under a separate owner order.
-- The duplicate guard is enforced in src/harness/money-out.js (an open
-- instruction for the same payee + amount is refused at creation).
CREATE TABLE IF NOT EXISTS harness_payout_instructions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  project_id BIGINT UNSIGNED NOT NULL,
  payee VARCHAR(200) NOT NULL,
  amount_cents BIGINT NOT NULL,
  method VARCHAR(20) NOT NULL DEFAULT 'ach',
  due_date DATE NULL,
  job_id BIGINT NULL,
  memo VARCHAR(500) NOT NULL DEFAULT '',
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  rail_state VARCHAR(24) NOT NULL DEFAULT 'not_connected',
  approval_id BIGINT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_hpi_scope (workspace_id, project_id, status, id),
  INDEX idx_hpi_payee (workspace_id, project_id, payee, amount_cents)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
