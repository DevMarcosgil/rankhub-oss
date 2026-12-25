-- GHL parity wave 2, lane 17 (2026-10-19), Payments: payment links, order forms, text to pay, orders, subscriptions, and the
-- shipping, pickup, tax and fee settings an order is priced with. Money is integer cents. Nothing charges until the processor
-- layer (migration 312) is switched on.
--   crm_pay_links         a customer-facing page. form_style 'link' (one page), 'one_step' or 'two_step' order form. The address is
--                         a random token shown once, only its SHA-256 is kept. contact_id / document_id / fixed_amount_cents
--                         make a text-to-pay request: the link is for one customer and one invoice or amount.
--   crm_pay_link_lines    what the link sells: a product and optionally a catalog price, the amount copied when the link was saved.
--   crm_orders            one per checkout. Every order has an invoice (document_id) so Books sees the sale like any invoice.
--                         status pending | paid | canceled | refunded; fulfillment unfulfilled | fulfilled | returned.
--   crm_order_lines       the lines as sold (copies, so a later price edit never changes an order).
--   crm_pay_subscriptions a recurring charge at the processor, mirrored here. Each paid period makes an issued, paid invoice.
--   crm_ship_zones        shipping by state: a flat rate, optionally free over an amount.
--   crm_tax_regions       sales tax rate by ship-to state; the project's own rate (Settings) applies elsewhere and to pickup.
--   crm_store_settings    origin address, pickup, whether shipping is offered, whether shipping is taxed. One row per project.
--   crm_pay_fees          extra charges added to an order (a handling or service fee): fixed or percent, taxable or not.
--   crm_pay_options       subscription retry rules and payment-link defaults. One row per project.
-- resumable
CREATE TABLE IF NOT EXISTS crm_pay_options (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  sub_retry_days VARCHAR(40) NOT NULL DEFAULT '3,5,7',
  sub_after_final VARCHAR(8) NOT NULL DEFAULT 'cancel',
  link_expiry_days INT NULL,
  link_collect_phone TINYINT NOT NULL DEFAULT 0,
  link_allow_coupon TINYINT NOT NULL DEFAULT 1,
  link_success_message VARCHAR(300) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_pay_options_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS crm_store_settings (
  project_id INT NOT NULL PRIMARY KEY,
  workspace_id INT NOT NULL,
  shipping_enabled TINYINT NOT NULL DEFAULT 0,
  pickup_enabled TINYINT NOT NULL DEFAULT 0,
  tax_on_shipping TINYINT NOT NULL DEFAULT 0,
  origin_name VARCHAR(120) NOT NULL DEFAULT '',
  origin_address VARCHAR(300) NOT NULL DEFAULT '',
  origin_state CHAR(2) NOT NULL DEFAULT '',
  pickup_instructions VARCHAR(500) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_store_settings_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS crm_ship_zones (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  states VARCHAR(300) NOT NULL,
  flat_rate_cents BIGINT NOT NULL DEFAULT 0,
  free_over_cents BIGINT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_ship_zones (workspace_id, project_id, active, position)
);
CREATE TABLE IF NOT EXISTS crm_tax_regions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  state CHAR(2) NOT NULL,
  label VARCHAR(80) NOT NULL DEFAULT '',
  rate_bp INT NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_tax_region (project_id, state),
  INDEX idx_crm_tax_regions (workspace_id, project_id, active)
);
CREATE TABLE IF NOT EXISTS crm_pay_fees (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'fixed',
  fee_cents BIGINT NOT NULL DEFAULT 0,
  percent_bp INT NOT NULL DEFAULT 0,
  taxable TINYINT NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_pay_fees (workspace_id, project_id, active)
);
CREATE TABLE IF NOT EXISTS crm_pay_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint CHAR(6) NOT NULL DEFAULT '',
  title VARCHAR(120) NOT NULL,
  description VARCHAR(1000) NOT NULL DEFAULT '',
  form_style VARCHAR(10) NOT NULL DEFAULT 'link',
  channel VARCHAR(16) NOT NULL DEFAULT 'payment_link',
  provider VARCHAR(16) NOT NULL DEFAULT 'stripe',
  delivery VARCHAR(8) NOT NULL DEFAULT 'none',
  allow_coupon TINYINT NOT NULL DEFAULT 1,
  collect_phone TINYINT NOT NULL DEFAULT 0,
  success_message VARCHAR(300) NOT NULL DEFAULT '',
  redirect_url VARCHAR(500) NOT NULL DEFAULT '',
  contact_id BIGINT NULL,
  document_id BIGINT NULL,
  fixed_amount_cents BIGINT NULL,
  max_uses INT NULL,
  uses INT NOT NULL DEFAULT 0,
  expires_on DATE NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  sent_via VARCHAR(5) NOT NULL DEFAULT '',
  sent_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_link_token (token_hash),
  INDEX idx_crm_pay_links (workspace_id, project_id, status, id)
);
CREATE TABLE IF NOT EXISTS crm_pay_link_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  link_id BIGINT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  product_id BIGINT NULL,
  price_id BIGINT NULL,
  description VARCHAR(500) NOT NULL,
  quantity_milli BIGINT NOT NULL DEFAULT 1000,
  unit_price_cents BIGINT NOT NULL,
  taxable TINYINT NOT NULL DEFAULT 1,
  allow_quantity TINYINT NOT NULL DEFAULT 0,
  recurring_unit VARCHAR(8) NULL,
  recurring_count INT NOT NULL DEFAULT 1,
  INDEX idx_crm_pay_link_lines (workspace_id, link_id, position)
);
CREATE TABLE IF NOT EXISTS crm_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  number VARCHAR(24) NOT NULL,
  contact_id BIGINT NOT NULL,
  link_id BIGINT NULL,
  document_id BIGINT NULL,
  source VARCHAR(12) NOT NULL DEFAULT 'link',
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  fulfillment VARCHAR(12) NOT NULL DEFAULT 'unfulfilled',
  delivery VARCHAR(8) NOT NULL DEFAULT 'none',
  ship_name VARCHAR(120) NOT NULL DEFAULT '',
  ship_line1 VARCHAR(200) NOT NULL DEFAULT '',
  ship_line2 VARCHAR(200) NOT NULL DEFAULT '',
  ship_city VARCHAR(100) NOT NULL DEFAULT '',
  ship_state CHAR(2) NOT NULL DEFAULT '',
  ship_zip VARCHAR(12) NOT NULL DEFAULT '',
  tracking_number VARCHAR(80) NOT NULL DEFAULT '',
  subtotal_cents BIGINT NOT NULL DEFAULT 0,
  discount_cents BIGINT NOT NULL DEFAULT 0,
  shipping_cents BIGINT NOT NULL DEFAULT 0,
  fees_cents BIGINT NOT NULL DEFAULT 0,
  tax_cents BIGINT NOT NULL DEFAULT 0,
  total_cents BIGINT NOT NULL DEFAULT 0,
  coupon_code VARCHAR(32) NOT NULL DEFAULT '',
  notes VARCHAR(1000) NOT NULL DEFAULT '',
  request_key CHAR(36) NOT NULL,
  paid_at DATETIME NULL,
  fulfilled_at DATETIME NULL,
  canceled_at DATETIME NULL,
  confirmed_at DATETIME NULL,
  abandoned_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_order_number (project_id, number),
  UNIQUE KEY uq_crm_order_request (project_id, request_key),
  INDEX idx_crm_orders (workspace_id, project_id, status, id),
  INDEX idx_crm_orders_contact (workspace_id, contact_id),
  INDEX idx_crm_orders_doc (workspace_id, document_id)
);
CREATE TABLE IF NOT EXISTS crm_order_lines (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  order_id BIGINT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  kind VARCHAR(8) NOT NULL DEFAULT 'item',
  product_id BIGINT NULL,
  price_id BIGINT NULL,
  description VARCHAR(500) NOT NULL,
  quantity_milli BIGINT NOT NULL,
  unit_price_cents BIGINT NOT NULL,
  taxable TINYINT NOT NULL DEFAULT 1,
  line_total_cents BIGINT NOT NULL DEFAULT 0,
  INDEX idx_crm_order_lines (workspace_id, order_id, position)
);
CREATE TABLE IF NOT EXISTS crm_pay_subscriptions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  provider VARCHAR(16) NOT NULL,
  provider_ref VARCHAR(80) NULL,
  checkout_ref VARCHAR(80) NULL,
  source VARCHAR(12) NOT NULL DEFAULT 'manual',
  link_id BIGINT NULL,
  document_id BIGINT NULL,
  product_id BIGINT NULL,
  price_id BIGINT NULL,
  description VARCHAR(500) NOT NULL,
  amount_cents BIGINT NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  interval_unit VARCHAR(8) NOT NULL,
  interval_count INT NOT NULL DEFAULT 1,
  taxable TINYINT NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  current_period_end DATETIME NULL,
  cancel_at_period_end TINYINT NOT NULL DEFAULT 0,
  failed_attempts INT NOT NULL DEFAULT 0,
  periods_paid INT NOT NULL DEFAULT 0,
  idem_key VARCHAR(80) NOT NULL,
  started_at DATETIME NULL,
  canceled_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_pay_sub_ref (project_id, provider, provider_ref),
  UNIQUE KEY uq_crm_pay_sub_idem (project_id, idem_key),
  INDEX idx_crm_pay_subs (workspace_id, project_id, status, id),
  INDEX idx_crm_pay_subs_contact (workspace_id, contact_id),
  INDEX idx_crm_pay_subs_checkout (workspace_id, provider, checkout_ref)
);
