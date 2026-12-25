-- resumable
-- Previously issued orders retain their original quantities, prices and supplier descriptions.
ALTER TABLE field_material_order_lines ADD COLUMN catalog_id BIGINT NULL;
ALTER TABLE field_material_order_lines ADD COLUMN catalog_identity_recorded TINYINT(1) NOT NULL DEFAULT 0;
