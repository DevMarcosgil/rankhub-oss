-- resumable
-- One revocable link for an explicitly assigned set of work orders at one property.
CREATE TABLE IF NOT EXISTS pm_vendor_links (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  vendor_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  issued_by INT NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  revoked_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_vendor_scope (workspace_id,project_id,property_id,vendor_id),
  UNIQUE KEY pm_vendor_token (token_hash)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_vendor_orders (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  link_id BIGINT NOT NULL,
  job_id BIGINT NOT NULL,
  work_order_id BIGINT NOT NULL,
  crew_id BIGINT NULL,
  lead_id BIGINT NULL,
  latest_id BIGINT NULL,
  assigned_by INT NOT NULL,
  assigned_at DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY pm_vendor_work_order (workspace_id,project_id,work_order_id),
  KEY pm_vendor_list (workspace_id,project_id,property_id,link_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS pm_vendor_invoices (
  id BIGINT NOT NULL AUTO_INCREMENT,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  order_id BIGINT NOT NULL,
  vendor_id BIGINT NOT NULL,
  invoice_no VARCHAR(60) NOT NULL,
  invoice_date DATE NOT NULL,
  amount_cents BIGINT NOT NULL,
  proof_sealed LONGTEXT NOT NULL,
  status VARCHAR(20) NOT NULL,
  submitted_at DATETIME(3) NOT NULL,
  reviewed_at DATETIME(3) NULL,
  reviewed_by INT NULL,
  review_note VARCHAR(500) NULL,
  ap_id BIGINT NULL,
  posted_at DATETIME(3) NULL,
  posted_by INT NULL,
  PRIMARY KEY (id),
  KEY pm_vendor_invoice_no (workspace_id,project_id,vendor_id,invoice_no),
  KEY pm_vendor_invoice_review (workspace_id,project_id,property_id,status)
) ENGINE=InnoDB;
