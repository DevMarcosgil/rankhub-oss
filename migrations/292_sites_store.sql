-- resumable
-- Online store for native sites (GHL parity wave 2, lane 11). A store is a site of kind=store. Money is integer cents.
-- Checkout does not take cards itself: an order becomes a normal RankHub invoice (the existing Payments code, so tax, numbering
-- and Books posting are the same as every other invoice), and card payment goes through src/sites/pay-adapter.js, which is
-- switched off until a processor exists. Stock is checked and taken inside the order's transaction.
--   site_products.source   manual | shopify | printify (where an imported product came from; external_id is that system's id)
--   site_carriers          shipping carriers. kind=custom asks an https endpoint for rates; shipstation, shippo and printify
--                          are adapter slots that stay off until the owner's key exists (no key is stored here)
--   site_orders.status     awaiting_payment | paid | fulfilled | cancelled
CREATE TABLE IF NOT EXISTS site_shipping_profiles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  is_default TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  KEY ix_site_ship_prof (workspace_id, project_id, archived_at)
);

-- regions: comma list of US state codes (KY), country codes (US) or * for everywhere else
CREATE TABLE IF NOT EXISTS site_shipping_zones (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  profile_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  regions VARCHAR(500) NOT NULL DEFAULT '*',
  position INT NOT NULL DEFAULT 0,
  KEY ix_site_ship_zone (workspace_id, project_id, profile_id)
);

-- kind: flat | by_total | by_weight | free_over. A rate applies when the order total (cents) and weight (grams) fall in its range.
CREATE TABLE IF NOT EXISTS site_shipping_rates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  zone_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'flat',
  min_total_cents BIGINT NOT NULL DEFAULT 0,
  max_total_cents BIGINT NULL,
  min_weight_g INT NOT NULL DEFAULT 0,
  max_weight_g INT NULL,
  price_cents BIGINT NOT NULL DEFAULT 0,
  KEY ix_site_ship_rate (workspace_id, project_id, zone_id)
);

CREATE TABLE IF NOT EXISTS site_carriers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  name VARCHAR(80) NOT NULL,
  config TEXT NULL,
  enabled TINYINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_site_carrier (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS site_products (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  slug VARCHAR(80) NOT NULL,
  name VARCHAR(160) NOT NULL,
  description VARCHAR(2000) NOT NULL DEFAULT '',
  image_url VARCHAR(500) NOT NULL DEFAULT '',
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  price_cents BIGINT NOT NULL DEFAULT 0,
  compare_at_cents BIGINT NULL,
  sku VARCHAR(60) NOT NULL DEFAULT '',
  taxable TINYINT NOT NULL DEFAULT 1,
  track_stock TINYINT NOT NULL DEFAULT 0,
  stock INT NULL,
  requires_shipping TINYINT NOT NULL DEFAULT 1,
  weight_g INT NOT NULL DEFAULT 0,
  shipping_profile_id BIGINT NULL,
  source VARCHAR(10) NOT NULL DEFAULT 'manual',
  external_id VARCHAR(80) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  archived_at DATETIME(3) NULL,
  UNIQUE KEY uq_site_product (site_id, slug),
  KEY ix_site_product_scope (workspace_id, project_id, site_id, archived_at)
);

CREATE TABLE IF NOT EXISTS site_product_variants (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  product_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  sku VARCHAR(60) NOT NULL DEFAULT '',
  price_cents BIGINT NOT NULL DEFAULT 0,
  stock INT NULL,
  position INT NOT NULL DEFAULT 0,
  archived_at DATETIME(3) NULL,
  KEY ix_site_variant_prod (workspace_id, project_id, product_id)
);

CREATE TABLE IF NOT EXISTS site_product_media (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  product_id BIGINT NOT NULL,
  url VARCHAR(500) NOT NULL,
  alt VARCHAR(200) NOT NULL DEFAULT '',
  position INT NOT NULL DEFAULT 0,
  KEY ix_site_media_prod (workspace_id, project_id, product_id)
);

-- A checkout upsell: when the cart holds trigger_product_id (or anything, when it is NULL), offer offer_product_id at discount_bp
-- (basis points, 0 to 10000) off. Active ones show on the cart page; adding one marks the line as an upsell.
CREATE TABLE IF NOT EXISTS site_upsells (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  trigger_product_id BIGINT NULL,
  offer_product_id BIGINT NOT NULL,
  headline VARCHAR(120) NOT NULL DEFAULT '',
  discount_bp INT NOT NULL DEFAULT 0,
  active TINYINT NOT NULL DEFAULT 1,
  position INT NOT NULL DEFAULT 0,
  KEY ix_site_upsell (workspace_id, project_id, site_id)
);

CREATE TABLE IF NOT EXISTS site_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  page_id BIGINT NULL,
  contact_id BIGINT NOT NULL,
  document_id BIGINT NULL,
  request_key CHAR(36) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'awaiting_payment',
  subtotal_cents BIGINT NOT NULL DEFAULT 0,
  shipping_cents BIGINT NOT NULL DEFAULT 0,
  total_cents BIGINT NOT NULL DEFAULT 0,
  shipping_label VARCHAR(120) NOT NULL DEFAULT '',
  ship_to TEXT NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_site_order_key (site_id, request_key),
  KEY ix_site_order_scope (workspace_id, project_id, site_id, created_at)
);

CREATE TABLE IF NOT EXISTS site_order_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  order_id BIGINT NOT NULL,
  product_id BIGINT NULL,
  variant_id BIGINT NULL,
  name VARCHAR(200) NOT NULL,
  sku VARCHAR(60) NOT NULL DEFAULT '',
  quantity INT NOT NULL DEFAULT 1,
  unit_price_cents BIGINT NOT NULL DEFAULT 0,
  line_total_cents BIGINT NOT NULL DEFAULT 0,
  is_upsell TINYINT NOT NULL DEFAULT 0,
  KEY ix_site_order_item (workspace_id, project_id, order_id)
);
