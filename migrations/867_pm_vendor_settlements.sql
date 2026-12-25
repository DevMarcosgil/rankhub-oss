-- resumable
-- Owner observations only. Current AP, bank and reconciliation status stay in Books.
CREATE TABLE IF NOT EXISTS pm_vendor_settlements (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  batch_id BIGINT NOT NULL,
  ap_id BIGINT NOT NULL,
  journal_id BIGINT NOT NULL,
  reconciliation_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  paid_on DATE NOT NULL,
  source_digest CHAR(64) NOT NULL,
  reference_sealed TEXT NOT NULL,
  verified_by INT NOT NULL,
  verified_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_vendor_payment_proof (workspace_id,project_id,batch_id,ap_id,source_digest)
) ENGINE=InnoDB;
