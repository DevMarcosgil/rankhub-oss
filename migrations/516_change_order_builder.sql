-- resumable
-- Roofr RX-w3-19 (2026-11-27): the change-order builder. Additive: four columns on field_change_orders, one ADD COLUMN per
-- statement (the runner skips a column that already exists), so a replay after a crash is safe. MySQL 8 and MariaDB 10.11.
--   sections        JSON [{ "id": "s1", "name": "Added work" }, ...] in display order. NULL = no sections: the one implicit
--                   section every change order made before this has, rendered and totalled exactly as it was. The lines stay
--                   in the existing `lines` column; each line may carry id, section (a section id), taxable and catalog_id.
--   tax_rate_bp     sales tax in basis points on the taxable lines. 0 = none (every change order made before this).
--   subtotal_cents  the lines added up (before tax). NULL on an older change order: its delta_cents is its subtotal.
--   tax_cents       the tax amount. delta_cents stays the whole change (subtotal + tax), so signed totals and every list still sum it.
ALTER TABLE field_change_orders ADD COLUMN sections JSON NULL;
ALTER TABLE field_change_orders ADD COLUMN tax_rate_bp INT NOT NULL DEFAULT 0;
ALTER TABLE field_change_orders ADD COLUMN subtotal_cents INT NULL;
ALTER TABLE field_change_orders ADD COLUMN tax_cents INT NOT NULL DEFAULT 0;
