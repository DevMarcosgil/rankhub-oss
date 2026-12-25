-- GHL lane batch B5 (2026-10-02): products, estimates, invoices, manually recorded payments, numbering and payment
-- settings. Money is integer cents (BIGINT); quantities are thousandths (12.5 squares = 12500). No payment provider:
-- online payment, text-to-pay and Stripe stay off. Every row carries workspace_id + project_id.
-- MariaDB 10.11 compatible: no generated columns, no CASE/IN in DDL, no functional indexes.
CREATE TABLE IF NOT EXISTS crm_products (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  unit VARCHAR(20) NOT NULL DEFAULT 'each',
  price_cents BIGINT NOT NULL DEFAULT 0,
  taxable TINYINT NOT NULL DEFAULT 1,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_products (workspace_id, project_id, archived_at)
);

CREATE TABLE IF NOT EXISTS crm_payment_settings (
  project_id INT PRIMARY KEY,
  workspace_id INT NOT NULL,
  business_name VARCHAR(160) NOT NULL DEFAULT '',
  business_address VARCHAR(300) NOT NULL DEFAULT '',
  business_phone VARCHAR(40) NOT NULL DEFAULT '',
  business_email VARCHAR(254) NOT NULL DEFAULT '',
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  tax_rate_bp INT NOT NULL DEFAULT 0,
  invoice_prefix VARCHAR(10) NOT NULL DEFAULT 'INV-',
  estimate_prefix VARCHAR(10) NOT NULL DEFAULT 'EST-',
  default_terms VARCHAR(2000) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS crm_doc_counters (
  project_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  next_number INT NOT NULL DEFAULT 1,
  PRIMARY KEY (project_id, kind)
);

-- kind: estimate | invoice. Estimate status: draft | sent | accepted | declined | invoiced.
-- Invoice status: draft | issued | partial | paid | void. snapshot freezes business + customer at send/issue time.
CREATE TABLE IF NOT EXISTS crm_documents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  number VARCHAR(24) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  contact_id BIGINT NOT NULL,
  opportunity_id BIGINT NULL,
  source_document_id BIGINT NULL,
  title VARCHAR(160) NOT NULL DEFAULT '',
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  issue_date DATE NULL,
  due_date DATE NULL,
  discount_cents BIGINT NOT NULL DEFAULT 0,
  tax_rate_bp INT NOT NULL DEFAULT 0,
  subtotal_cents BIGINT NOT NULL DEFAULT 0,
  tax_cents BIGINT NOT NULL DEFAULT 0,
  total_cents BIGINT NOT NULL DEFAULT 0,
  paid_cents BIGINT NOT NULL DEFAULT 0,
  notes VARCHAR(2000) NOT NULL DEFAULT '',
  terms VARCHAR(2000) NOT NULL DEFAULT '',
  public_token CHAR(32) NOT NULL,
  snapshot TEXT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  responded_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_doc_token (public_token),
  UNIQUE KEY uq_crm_doc_number (project_id, kind, number),
  INDEX idx_crm_docs (workspace_id, project_id, kind, status),
  INDEX idx_crm_docs_contact (workspace_id, contact_id)
);

CREATE TABLE IF NOT EXISTS crm_document_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  position INT NOT NULL,
  product_id BIGINT NULL,
  description VARCHAR(500) NOT NULL,
  unit VARCHAR(20) NOT NULL DEFAULT 'each',
  quantity_milli BIGINT NOT NULL,
  unit_price_cents BIGINT NOT NULL,
  taxable TINYINT NOT NULL DEFAULT 1,
  line_total_cents BIGINT NOT NULL,
  INDEX idx_crm_doc_lines (workspace_id, document_id, position)
);

-- Payments recorded by staff (check, cash, card on a terminal, ACH). Nothing here charges anyone.
CREATE TABLE IF NOT EXISTS crm_manual_payments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  method VARCHAR(10) NOT NULL,
  reference VARCHAR(120) NOT NULL DEFAULT '',
  received_on DATE NOT NULL,
  request_key CHAR(36) NOT NULL,
  recorded_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_payment_key (document_id, request_key),
  INDEX idx_crm_payments (workspace_id, project_id, received_on)
);
