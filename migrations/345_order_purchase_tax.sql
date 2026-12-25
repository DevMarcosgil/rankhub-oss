-- resumable
-- Roofr parity lane L4 (RX-w4-31): purchase tax on the material order itself. Additive: one column, default 0 (no tax).
ALTER TABLE field_material_orders ADD COLUMN purchase_tax_pct DECIMAL(5,2) NOT NULL DEFAULT 0;
