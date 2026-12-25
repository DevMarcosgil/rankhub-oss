-- GHL parity lane 6 (2026-10-19), Payments native parts: price catalog and coupon codes. No payment provider, nothing is charged.
--   crm_prices               many priced options per product, one-time or recurring (every N weeks, months or years). Money is integer cents.
--                            A price used as a document line copies its amount at that moment, so editing a price never changes a document.
--   crm_coupons              discount codes: percent (basis points) or fixed cents, start and end day, total use limit, once per customer,
--                            optional list of product ids it applies to (JSON array, NULL = every line).
--   crm_coupon_redemptions   one row per document a coupon is applied to. released_at is set when the coupon is removed or the document is
--                            voided or deleted, and only rows with released_at NULL count toward the limits.
--   crm_documents            coupon_* columns freeze the applied coupon (kind, value, products). discount_cents stays the TOTAL discount that
--                            Books, the PDF and the public page read, and coupon_discount_cents is the coupon's part of it.
--   crm_document_lines       price_id names the catalog price a line was added from.
-- resumable
CREATE TABLE IF NOT EXISTS crm_prices (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  product_id BIGINT NOT NULL,
  label VARCHAR(80) NOT NULL DEFAULT '',
  kind VARCHAR(10) NOT NULL DEFAULT 'one_time',
  amount_cents BIGINT NOT NULL DEFAULT 0,
  compare_at_cents BIGINT NULL,
  interval_unit VARCHAR(8) NULL,
  interval_count INT NOT NULL DEFAULT 1,
  archived_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_prices (workspace_id, project_id, product_id, archived_at)
);
CREATE TABLE IF NOT EXISTS crm_coupons (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  code VARCHAR(32) NOT NULL,
  kind VARCHAR(8) NOT NULL,
  percent_bp INT NULL,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  starts_on DATE NULL,
  ends_on DATE NULL,
  max_redemptions INT NULL,
  once_per_customer TINYINT NOT NULL DEFAULT 0,
  product_ids TEXT NULL,
  archived_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_coupon_code (project_id, code),
  INDEX idx_crm_coupons (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS crm_coupon_redemptions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  coupon_id BIGINT NOT NULL,
  document_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  released_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_redeem_coupon (workspace_id, project_id, coupon_id, released_at),
  INDEX idx_crm_redeem_doc (workspace_id, document_id, released_at)
);
ALTER TABLE crm_documents ADD COLUMN coupon_id BIGINT NULL;
ALTER TABLE crm_documents ADD COLUMN coupon_code VARCHAR(32) NOT NULL DEFAULT '';
ALTER TABLE crm_documents ADD COLUMN coupon_kind VARCHAR(8) NULL;
ALTER TABLE crm_documents ADD COLUMN coupon_value BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_documents ADD COLUMN coupon_products TEXT NULL;
ALTER TABLE crm_documents ADD COLUMN coupon_discount_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_document_lines ADD COLUMN price_id BIGINT NULL;
