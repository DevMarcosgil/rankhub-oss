-- GHL parity W6.4 D-A4-039: product length, width and height in millimetres (flag CRM_STORE_PRODUCT_DIMS, default off).
-- Additive: three nullable columns. Blank = not given. Existing products are unchanged.
ALTER TABLE site_products ADD COLUMN IF NOT EXISTS length_mm INT NULL;
ALTER TABLE site_products ADD COLUMN IF NOT EXISTS width_mm INT NULL;
ALTER TABLE site_products ADD COLUMN IF NOT EXISTS height_mm INT NULL;
