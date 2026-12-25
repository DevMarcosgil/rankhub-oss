-- resumable
-- Existing products remain available across all offices. Document lines keep their stored names and prices.
ALTER TABLE crm_products ADD COLUMN location_id BIGINT NULL;
ALTER TABLE crm_products ADD INDEX idx_crm_products_office (workspace_id,project_id,location_id);
ALTER TABLE field_catalog ADD COLUMN location_id BIGINT NULL;
ALTER TABLE field_catalog ADD INDEX idx_field_catalog_office (workspace_id,project_id,location_id);
