-- 216_pm_approvals.sql (realty field RF3, 2026-10-10): the owner's approval of a priced work order.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md (Data model "216_pm_approvals",
-- Flow 1 step 6, Decision 8, routes 11, 19 and 20). Work orders are field_work_orders (migrations/122_r11_money_workorders.sql,
-- approval column from 211); owners are pm_ownerships (212); contacts crm_contacts (051).
-- resumable
-- pm_owner_approvals.amount_cents      the price the owner is asked about: the work order's not-to-exceed price, BIGINT cents
-- pm_owner_approvals.proposal_id       NULL = no proposal (RF3 asks on the not-to-exceed price only)
-- pm_owner_approvals.status            pending | approved | declined | expired (expired = superseded by a new price, by
--                                      another owner's decision or by the work order's cancel; never by time)
-- pm_owner_approvals.via               portal | staff: who recorded the decision
-- pm_owner_approvals.decided_note      the owner's or staff's note, '' = none
-- One row per owner contact per work order: UNIQUE (work_order_id, owner_contact_id), both NOT NULL
-- No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS pm_owner_approvals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  work_order_id BIGINT NOT NULL,
  property_id BIGINT NOT NULL,
  owner_contact_id BIGINT NOT NULL,
  amount_cents BIGINT NOT NULL,
  proposal_id BIGINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  decided_at DATETIME(3) NULL,
  decided_note VARCHAR(500) NOT NULL DEFAULT '',
  via VARCHAR(10) NOT NULL DEFAULT 'portal',
  created_by INT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_owner_approvals (work_order_id, owner_contact_id),
  INDEX idx_pm_owner_approvals_scope (workspace_id, project_id, status),
  INDEX idx_pm_owner_approvals_owner (project_id, owner_contact_id, status),
  INDEX idx_pm_owner_approvals_property (project_id, property_id)
);
