-- resumable
-- Payments recorded against an estimate (CE-49). Not Books, and not field_ar.
-- amount_cents is required because a payment without an amount is not stored.
-- paid_on, method and note stay NULL when left blank.
CREATE TABLE IF NOT EXISTS field_estimate_payments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  estimate_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  paid_on DATE NULL,
  method VARCHAR(40) NULL,
  note VARCHAR(500) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_estimate_payments (workspace_id, project_id, estimate_id, id)
);
