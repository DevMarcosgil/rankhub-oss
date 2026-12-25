-- GHL parity wave 2, lane 17 (2026-10-19), Payments part 2: store products and stock, collections, product reviews, gift card sales,
-- affiliate commissions and payouts, and the coupon-expired marker. Money is integer cents. Nothing charges until the processor is on.
--   crm_products          store_visible / track_inventory / stock_qty / allow_backorder, and kind 'item' or 'gift_card' (a sold gift card).
--   crm_store_collections manual (listed products) or smart (a rule over price and name); crm_store_collection_items lists a manual one.
--   crm_inventory_moves   every stock change with a reason; request_key makes a repeated take or return a no-op.
--   crm_store_reviews     a review of a product the shopper bought (one per order and product), published after a person approves it.
--   crm_gift_card_sales   a gift card made because a gift card product was paid for: who gets it and the card made.
--   crm_payaff_*          affiliates tied to a coupon code, the commission a paid invoice earns, and payouts a person records.
--   crm_coupons.expiry_noted_at  set once the coupon-expired trigger has been raised.
-- resumable
ALTER TABLE crm_products ADD COLUMN kind VARCHAR(10) NOT NULL DEFAULT 'item';
ALTER TABLE crm_products ADD COLUMN store_visible TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_products ADD COLUMN track_inventory TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_products ADD COLUMN stock_qty INT NOT NULL DEFAULT 0;
ALTER TABLE crm_products ADD COLUMN allow_backorder TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_coupons ADD COLUMN expiry_noted_at DATETIME NULL;
CREATE TABLE IF NOT EXISTS crm_store_collections (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'manual',
  rule TEXT NULL,
  position INT NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_store_collections (workspace_id, project_id, active, position)
);
CREATE TABLE IF NOT EXISTS crm_store_collection_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  collection_id BIGINT NOT NULL,
  product_id BIGINT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_crm_collection_item (collection_id, product_id),
  INDEX idx_crm_collection_items (workspace_id, collection_id, position)
);
CREATE TABLE IF NOT EXISTS crm_inventory_moves (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  product_id BIGINT NOT NULL,
  delta INT NOT NULL,
  stock_after INT NOT NULL,
  reason VARCHAR(12) NOT NULL,
  order_id BIGINT NULL,
  note VARCHAR(200) NOT NULL DEFAULT '',
  request_key VARCHAR(60) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_inventory_key (product_id, request_key),
  INDEX idx_crm_inventory (workspace_id, project_id, product_id, id)
);
CREATE TABLE IF NOT EXISTS crm_store_reviews (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  product_id BIGINT NOT NULL,
  order_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  rating TINYINT NOT NULL,
  title VARCHAR(120) NOT NULL DEFAULT '',
  body VARCHAR(2000) NOT NULL DEFAULT '',
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_review (order_id, product_id),
  INDEX idx_crm_reviews (workspace_id, project_id, product_id, status)
);
CREATE TABLE IF NOT EXISTS crm_gift_card_sales (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  order_id BIGINT NOT NULL,
  order_line_id BIGINT NOT NULL,
  card_id BIGINT NULL,
  recipient_name VARCHAR(160) NOT NULL DEFAULT '',
  recipient_email VARCHAR(254) NOT NULL DEFAULT '',
  message VARCHAR(500) NOT NULL DEFAULT '',
  sent_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_gift_sale_line (order_line_id),
  INDEX idx_crm_gift_sales (workspace_id, project_id, order_id)
);
CREATE TABLE IF NOT EXISTS crm_payaff_affiliates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  email VARCHAR(254) NOT NULL DEFAULT '',
  contact_id BIGINT NULL,
  coupon_id BIGINT NOT NULL,
  commission_bp INT NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_payaff_coupon (project_id, coupon_id),
  INDEX idx_crm_payaff (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS crm_payaff_payouts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  method VARCHAR(20) NOT NULL DEFAULT 'other',
  reference VARCHAR(120) NOT NULL DEFAULT '',
  paid_on DATE NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_payaff_payouts (workspace_id, project_id, affiliate_id)
);
CREATE TABLE IF NOT EXISTS crm_payaff_commissions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  affiliate_id BIGINT NOT NULL,
  document_id BIGINT NOT NULL,
  base_cents BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'pending',
  payout_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_payaff_doc (document_id),
  INDEX idx_crm_payaff_comm (workspace_id, project_id, affiliate_id, status)
);
