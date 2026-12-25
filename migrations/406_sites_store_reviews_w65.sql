-- resumable
-- GHL parity W6.5 (stores): product reviews on native store sites (D-A4-040). Additive: one new table.
--   site_product_reviews  one review per paid order and product (the order and its email are the proof a buyer bought it).
--                         status: pending (default, not shown) | published (shown, counted in stars) | hidden (kept, not shown).
--                         Nothing is sent to anyone when a review is written; the owner or admin moderates it.
CREATE TABLE IF NOT EXISTS site_product_reviews (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  site_id BIGINT NOT NULL,
  product_id BIGINT NOT NULL,
  order_id BIGINT NOT NULL,
  author VARCHAR(80) NOT NULL DEFAULT '',
  rating TINYINT NOT NULL,
  title VARCHAR(120) NOT NULL DEFAULT '',
  body VARCHAR(2000) NOT NULL DEFAULT '',
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY ux_site_review_order (workspace_id, project_id, order_id, product_id),
  KEY ix_site_review_product (workspace_id, project_id, site_id, product_id, status)
);
