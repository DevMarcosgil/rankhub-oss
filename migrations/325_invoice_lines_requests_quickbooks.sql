-- resumable
-- Roofr re-audit row RF-11 (2026-10-30, lane D): invoice lines priced from cost and margin, payment requests kept apart
-- from recorded payments, and a QuickBooks link record per invoice. Everything is additive; a line or document
-- without the new columns reads exactly as before (sub_total_cents NULL = the old quantity x unit price line).
-- Money is integer cents, quantities stay quantity_milli (x1000), rates are basis points. No CHARACTER SET / COLLATE.

-- Lines: unit cost, profit (margin or markup, in basis points, read with the document's profit_type), the subtotal the
-- profit rule produced, a customer-visible flag, the catalog item it came from and a longer customer-facing detail.
ALTER TABLE crm_document_lines ADD cost_cents BIGINT NULL;
ALTER TABLE crm_document_lines ADD profit_bp INT NULL;
ALTER TABLE crm_document_lines ADD sub_total_cents BIGINT NULL;
ALTER TABLE crm_document_lines ADD visible TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_document_lines ADD catalog_item_id BIGINT NULL;
ALTER TABLE crm_document_lines ADD catalog_source VARCHAR(8) NULL;
ALTER TABLE crm_document_lines ADD detail VARCHAR(1000) NOT NULL DEFAULT '';

-- Documents: profit type, a named discount by percent or value, an adjusted subtotal override, memo and footer.
ALTER TABLE crm_documents ADD profit_type VARCHAR(8) NOT NULL DEFAULT 'margin';
ALTER TABLE crm_documents ADD discount_kind VARCHAR(8) NOT NULL DEFAULT 'value';
ALTER TABLE crm_documents ADD discount_rate_bp INT NOT NULL DEFAULT 0;
ALTER TABLE crm_documents ADD discount_name VARCHAR(60) NOT NULL DEFAULT '';
ALTER TABLE crm_documents ADD adjusted_subtotal_cents BIGINT NULL;
ALTER TABLE crm_documents ADD memo VARCHAR(2000) NOT NULL DEFAULT '';
ALTER TABLE crm_documents ADD footer VARCHAR(2000) NOT NULL DEFAULT '';

-- Payment requests: what was asked of the customer (a percent of the total, a fixed amount, or the remainder), each with
-- its own status and due date. A recorded payment (crm_manual_payments) may settle one; the request then points at it.
CREATE TABLE IF NOT EXISTS crm_payment_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  percent_bp INT NOT NULL DEFAULT 0,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  label VARCHAR(120) NOT NULL DEFAULT '',
  status VARCHAR(10) NOT NULL DEFAULT 'requested',
  due_date DATE NULL,
  payment_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_pay_requests (workspace_id, project_id, document_id, status)
);

-- QuickBooks link state per invoice: the QuickBooks id once linked, which fields changed since the last sync, when it
-- last synced and the last message. Rows exist only after a sync attempt; no row = never linked.
CREATE TABLE IF NOT EXISTS crm_quickbooks_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  quickbooks_id VARCHAR(64) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'not_connected',
  outdated_fields TEXT NULL,
  last_sync_at DATETIME(3) NULL,
  last_message VARCHAR(300) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_qb_doc (workspace_id, document_id),
  INDEX idx_crm_qb_links (workspace_id, project_id, status)
);
