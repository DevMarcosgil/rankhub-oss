-- resumable
ALTER TABLE field_material_orders ADD COLUMN delivery_fee_cents BIGINT UNSIGNED NOT NULL DEFAULT 0;
ALTER TABLE field_material_orders ADD COLUMN delivery_fee_supplier VARCHAR(120) NOT NULL DEFAULT '';
-- An invoiced row with the default marker used the historical, pre-tax posting rule.
ALTER TABLE field_material_orders ADD COLUMN charges_finalized TINYINT(1) NOT NULL DEFAULT 0;
