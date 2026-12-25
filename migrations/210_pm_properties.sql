-- 210_pm_properties.sql (realty field RF1, 2026-10-08): the property and its units, the objects every property-management
-- and listing tool hangs off. Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md
-- (Data model "210_pm_properties", Decisions 3 and 8).
-- resumable
-- pm_properties.kind      residential | commercial | association
-- pm_properties.status    managed | listing | both | inactive (one row serves a managed rental and a listing, Decision 3)
-- approval_limit_cents    the owner approval limit, typed per property. NULL = blank = every priced work order goes to
--                         the owner (Decision 8). RankHub sets no default amount
-- reserve_cents           money the owner keeps on hand for this property, 0 = none
-- mgmt_document_id        the management agreement (field_documents.id), NULL = none
-- pm_units.label          unique per property in any case (the database collation), a single home has one unit Main
-- pm_units.status         vacant | occupied | notice | turn | offline
-- pm_units.qr_token       32 hex characters made at insert, the unit's future "Report a problem" link (RF2)
-- No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS pm_properties (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(160) NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'residential',
  address_line1 VARCHAR(255) NOT NULL DEFAULT '',
  city VARCHAR(80) NOT NULL DEFAULT '',
  state CHAR(2) NOT NULL DEFAULT '',
  postal VARCHAR(10) NOT NULL DEFAULT '',
  lat DECIMAL(9,6) NULL,
  lng DECIMAL(9,6) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'managed',
  approval_limit_cents BIGINT NULL,
  reserve_cents BIGINT NOT NULL DEFAULT 0,
  mgmt_document_id BIGINT NULL,
  notes TEXT NULL,
  archived_at DATETIME NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_pm_properties_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS pm_units (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  label VARCHAR(40) NOT NULL,
  beds TINYINT NULL,
  baths DECIMAL(3,1) NULL,
  sqft INT NULL,
  market_rent_cents BIGINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'vacant',
  qr_token CHAR(32) NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_units_label (project_id, property_id, label),
  UNIQUE KEY uq_pm_units_qr (qr_token),
  INDEX idx_pm_units_property (property_id)
);
