-- 223_realty_assets.sql (Property Management RF7, 2026-10-12): keys, signs, riders, lockboxes, keypads and remotes, and
-- who holds each one when. Spec: Data model row "223_realty_assets", route 15, Decision 9 ("Lockbox and door codes are
-- never stored"): there is no code column, and none may be added.
-- resumable
-- rf_assets.kind                key | sign | rider | lockbox | keypad | remote
-- rf_assets.serial              '' = none; the same label twice needs a different serial
-- rf_assets.property_id         the property the item belongs to, 0 = office stock
-- rf_assets.status              in | out | lost | retired
-- rf_asset_moves.action         out | in | lost | found | retired (what the move was)
-- rf_asset_moves.to_user_id / to_contact_id / to_text   the holder on an 'out' move: a teammate, a contact or a typed name
-- rf_asset_moves.property_id    where it went, 0 = none
-- No CHARACTER SET or COLLATE here. Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS rf_assets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  label VARCHAR(80) NOT NULL,
  serial VARCHAR(60) NOT NULL DEFAULT '',
  property_id BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(8) NOT NULL DEFAULT 'in',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  revision INT NOT NULL DEFAULT 1,
  UNIQUE KEY uq_rf_assets (project_id, kind, label, serial),
  INDEX idx_rf_assets_property (project_id, property_id, status)
);
CREATE TABLE IF NOT EXISTS rf_asset_moves (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  asset_id BIGINT NOT NULL,
  action VARCHAR(8) NOT NULL,
  moved_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  to_user_id INT NULL,
  to_contact_id BIGINT NULL,
  to_text VARCHAR(160) NOT NULL DEFAULT '',
  property_id BIGINT NOT NULL DEFAULT 0,
  note VARCHAR(300) NOT NULL DEFAULT '',
  moved_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_rf_asset_moves_asset (asset_id, id)
);
