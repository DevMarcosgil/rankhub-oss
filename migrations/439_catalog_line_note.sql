-- resumable
-- Catalog comment and image shown on an estimate line (CE-26).
-- Both stay NULL until someone types a comment or uploads an image. NULL is empty, not a price.
ALTER TABLE field_catalog ADD COLUMN catalog_comment TEXT NULL;
ALTER TABLE field_catalog ADD COLUMN catalog_image_path VARCHAR(512) NULL;
