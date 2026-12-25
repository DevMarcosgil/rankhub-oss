-- 212_pm_people.sql (realty field RF1, 2026-10-08): contacts by role, owners with their shares, and the properties a
-- restricted field role may see. Spec: Data model "212_pm_people" and Permissions ("properties.assigned_only ... limits a
-- role to the properties listed on it"). Contacts are crm_contacts (migrations/051_crm.sql:3), companies crm_companies
-- (migrations/070_crm_depth.sql:4), roles field_roles (migration 096). Tenants and owners never get a login (Decision 4).
-- resumable
-- pm_contact_roles.role        owner | tenant | cosigner | occupant | seller | buyer | vendor
-- pm_contact_roles.property_id / unit_id   0 = none (NOT NULL because both sit in the UNIQUE key)
-- pm_ownerships                one holder per row, a contact or a company (the other id is 0). pct_bp = share in basis
--                              points (10000 = 100%). to_on NULL = the share is live. History is kept, never deleted
-- pm_role_properties           the properties listed on a field role that holds properties.assigned_only. Not in the
--                              spec's column list: the spec names the rule and no place to list the properties
-- No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS pm_contact_roles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NOT NULL,
  role VARCHAR(10) NOT NULL,
  property_id BIGINT NOT NULL DEFAULT 0,
  unit_id BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_contact_roles (project_id, contact_id, role, property_id, unit_id),
  INDEX idx_pm_contact_roles_property (project_id, property_id),
  INDEX idx_pm_contact_roles_unit (project_id, unit_id)
);
CREATE TABLE IF NOT EXISTS pm_ownerships (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL DEFAULT 0,
  company_id BIGINT NOT NULL DEFAULT 0,
  pct_bp INT NOT NULL,
  from_on DATE NOT NULL,
  to_on DATE NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_ownerships (property_id, contact_id, company_id, from_on),
  INDEX idx_pm_ownerships_contact (project_id, contact_id)
);
CREATE TABLE IF NOT EXISTS pm_role_properties (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  role_id BIGINT NOT NULL,
  property_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_role_properties (role_id, property_id),
  INDEX idx_pm_role_properties_property (property_id)
);
