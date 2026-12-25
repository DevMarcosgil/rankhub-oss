-- resumable
-- GoHighLevel parity W6.1 (invoices, estimates and payments). Additive and replay-safe: new tables, new columns with defaults.
--   crm_doc_files            files attached to an invoice or estimate (bytes live in src/field/files.js storage) (GHL-142)
--   crm_product_images       one picture per product, shown under estimate lines and in the customer gallery (GHLD-15)
--   crm_doc_recipients       several people on one estimate or invoice, each with their own link and their own view and answer (D-A6-020)
--   crm_invoice_revisions    the audit trail of an issued or part-paid invoice that was edited; amounts paid are recorded on every row (D-A6-027)
--   crm_pay_reminder_rules   the invoice-sent message, before-due, due-day and overdue reminders, by email or text (GHL-143)
--   crm_pay_reminder_log     one row per (invoice, rule): a reminder is made once, never twice (GHL-143)
--   crm_contact_tax_ids      the client's tax ID, printed on their invoices (D-A6-028)
--   crm_contract_items       one-time and recurring products a contract template or contract carries (D-A6-011)
--   crm_document_lines       + is_tip (the tip line GHL-135 adds, replaced when the tip changes)
--   crm_contracts            + invoice_id, billing_note (the invoice made when the contract was signed)
CREATE TABLE IF NOT EXISTS crm_doc_files (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  filename VARCHAR(200) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  bytes BIGINT NOT NULL DEFAULT 0,
  sha256 CHAR(64) NOT NULL,
  storage_key VARCHAR(200) NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_doc_files (workspace_id, project_id, document_id)
);

CREATE TABLE IF NOT EXISTS crm_product_images (
  product_id BIGINT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  filename VARCHAR(200) NOT NULL,
  mime VARCHAR(100) NOT NULL,
  bytes BIGINT NOT NULL DEFAULT 0,
  sha256 CHAR(64) NOT NULL,
  storage_key VARCHAR(200) NOT NULL,
  created_by INT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_product_images (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_doc_recipients (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  name VARCHAR(160) NOT NULL DEFAULT '',
  email VARCHAR(254) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint VARCHAR(12) NOT NULL DEFAULT '',
  viewed_at DATETIME(3) NULL,
  view_count INT NOT NULL DEFAULT 0,
  answer VARCHAR(10) NULL,
  answered_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_doc_recipient_token (token_hash),
  UNIQUE KEY uq_crm_doc_recipient_email (document_id, email),
  INDEX idx_crm_doc_recipients (workspace_id, project_id, document_id)
);

CREATE TABLE IF NOT EXISTS crm_invoice_revisions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  revision_no INT NOT NULL,
  reason VARCHAR(300) NOT NULL DEFAULT '',
  status_before VARCHAR(10) NOT NULL DEFAULT '',
  status_after VARCHAR(10) NOT NULL DEFAULT '',
  paid_cents BIGINT NOT NULL DEFAULT 0,
  credited_cents BIGINT NOT NULL DEFAULT 0,
  total_before_cents BIGINT NOT NULL DEFAULT 0,
  total_after_cents BIGINT NOT NULL DEFAULT 0,
  tax_rate_before_bp INT NOT NULL DEFAULT 0,
  tax_rate_after_bp INT NOT NULL DEFAULT 0,
  lines_before TEXT NULL,
  lines_after TEXT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_invoice_revision (document_id, revision_no),
  INDEX idx_crm_invoice_revisions (workspace_id, project_id, document_id)
);

CREATE TABLE IF NOT EXISTS crm_pay_reminder_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  days INT NOT NULL DEFAULT 0,
  channel VARCHAR(5) NOT NULL DEFAULT 'email',
  subject VARCHAR(200) NOT NULL DEFAULT '',
  body VARCHAR(2000) NOT NULL DEFAULT '',
  enabled TINYINT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_pay_reminder_rules (workspace_id, project_id, kind)
);

CREATE TABLE IF NOT EXISTS crm_pay_reminder_log (
  document_id BIGINT NOT NULL,
  rule_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  message_id BIGINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (document_id, rule_id),
  INDEX idx_crm_pay_reminder_log (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_contact_tax_ids (
  contact_id BIGINT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  tax_id VARCHAR(40) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contact_tax_ids (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_contract_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  owner_kind VARCHAR(8) NOT NULL,
  owner_id BIGINT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  product_id BIGINT NOT NULL,
  price_id BIGINT NULL,
  quantity_milli BIGINT NOT NULL DEFAULT 1000,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_contract_items (workspace_id, project_id, owner_kind, owner_id)
);

ALTER TABLE crm_document_lines ADD COLUMN is_tip TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_contracts ADD COLUMN invoice_id BIGINT NULL;
ALTER TABLE crm_contracts ADD COLUMN billing_note VARCHAR(300) NOT NULL DEFAULT '';
