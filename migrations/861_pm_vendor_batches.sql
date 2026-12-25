-- resumable
-- Frozen payment instructions and owner allocation snapshots. No bank, AP or ledger writes.
CREATE TABLE IF NOT EXISTS pm_vendor_batches (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  snapshot_json LONGTEXT NOT NULL,
  approved_by INT NOT NULL,
  approved_at DATETIME(3) NOT NULL,
  archived_by INT NULL,
  archived_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  KEY pm_vendor_batches_scope (workspace_id,project_id,id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_vendor_batch_bills (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  batch_id BIGINT NOT NULL,
  ap_id BIGINT NOT NULL,
  active_slot BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  UNIQUE KEY pm_vendor_active_bill (workspace_id,project_id,ap_id,active_slot),
  KEY pm_vendor_batch_lookup (workspace_id,project_id,batch_id)
) ENGINE=InnoDB;
