-- 231_pm_leases.sql (realty field RF5, 2026-10-11): leases, their parties and rent steps.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md, Data model row "213_pm_leases"
-- (213 is taken on main by 213_books_accounting_basis.sql, so the tables ship as 231), Flow 5, route 4. A lease sits on a
-- pm_units row (210). Parties are crm_contacts (051) with a role. The charges are 232.
-- resumable
-- pm_leases.status                draft | active | notice | ended (one live lease, active or notice, per unit: src/pm/leases.js)
-- pm_leases.property_id           the unit's property, kept for the listed-properties filter (not in the spec's column list)
-- pm_leases.end_on                NULL = month to month
-- pm_leases.due_day               the day of the month rent is due, 1-31 (a shorter month uses its last day)
-- pm_leases.late_fee_cents        NULL = no late fee (Decision 11: a blank fee drafts nothing)
-- pm_leases.grace_days            NULL = no late fee (a blank grace drafts nothing)
-- pm_leases.renewal_of_id         the lease this one renews, 0 = none
-- pm_leases.document_id           the lease or renewal offer document (field_documents 094), NULL = none
-- pm_leases.activated_at          when it went active; the charge generator never reaches before that month
-- pm_leases.move_out_on           the move-out day given with the notice, NULL = no notice yet
-- pm_lease_parties.role           tenant | cosigner | occupant
-- No nullable column in a UNIQUE key. No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying is a no-op
CREATE TABLE IF NOT EXISTS pm_leases (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  unit_id BIGINT NOT NULL,
  property_id BIGINT NOT NULL,
  start_on DATE NOT NULL,
  end_on DATE NULL,
  rent_cents BIGINT NOT NULL,
  deposit_cents BIGINT NOT NULL DEFAULT 0,
  due_day TINYINT NOT NULL DEFAULT 1,
  late_fee_cents BIGINT NULL,
  grace_days TINYINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  renewal_of_id BIGINT NOT NULL DEFAULT 0,
  document_id BIGINT NULL,
  activated_at DATETIME(3) NULL,
  move_out_on DATE NULL,
  ended_at DATETIME(3) NULL,
  created_by INT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_pm_leases_scope (workspace_id, project_id, status),
  INDEX idx_pm_leases_unit (project_id, unit_id, status),
  INDEX idx_pm_leases_property (project_id, property_id),
  INDEX idx_pm_leases_renewal (renewal_of_id)
);
CREATE TABLE IF NOT EXISTS pm_lease_parties (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  lease_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  role VARCHAR(10) NOT NULL DEFAULT 'tenant',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_lease_parties (lease_id, contact_id),
  INDEX idx_pm_lease_parties_contact (project_id, contact_id)
);
CREATE TABLE IF NOT EXISTS pm_rent_steps (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  lease_id BIGINT NOT NULL,
  effective_on DATE NOT NULL,
  rent_cents BIGINT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_rent_steps (lease_id, effective_on)
);
