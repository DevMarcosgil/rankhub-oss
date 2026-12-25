-- resumable
ALTER TABLE workspace_locations ADD COLUMN location_code VARCHAR(32) NOT NULL DEFAULT '';
ALTER TABLE workspace_locations ADD COLUMN brand_color CHAR(7) NOT NULL DEFAULT '';
ALTER TABLE workspace_locations ADD COLUMN secondary_color CHAR(7) NOT NULL DEFAULT '';
ALTER TABLE workspace_locations ADD COLUMN brand_logo MEDIUMTEXT NULL;
