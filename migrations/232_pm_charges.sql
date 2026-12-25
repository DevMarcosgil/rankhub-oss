-- 232_pm_charges.sql (realty field RF5, 2026-10-11): the lease charge schedule.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md, Data model row "214_pm_charges"
-- (shipped as 232 beside 231), Decisions 5 and 11, Flow 5. Posting a charge makes a CRM invoice (crm_documents 051/109)
-- to the lease's first tenant and stores its id here; Books posts that invoice through its own hooks. The unique key
-- makes the monthly generator an INSERT IGNORE (the pattern of src/field/plans.js).
-- resumable
-- pm_charges.kind                 rent | fee | utility | late | chargeback | deposit
-- pm_charges.period               YYYY-MM, the month the charge belongs to
-- pm_charges.seq                  0 for rent and late (one per period); 1, 2, ... for hand charges; the work order id for a charge-back
-- pm_charges.status               draft | posted | void (late fees stay draft until staff post them: Decision 11)
-- pm_charges.document_id          the CRM invoice, 0 = none yet (set as soon as the invoice exists, before it is issued)
-- pm_charges.source_work_order_id the charge-back's work order (field_work_orders), 0 = none
-- pm_charges.posting_at           a post in progress (a claim; older than 10 minutes = abandoned), NULL = none
-- No nullable column in a UNIQUE key. No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying is a no-op
CREATE TABLE IF NOT EXISTS pm_charges (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  lease_id BIGINT NOT NULL,
  kind VARCHAR(12) NOT NULL,
  period CHAR(7) NOT NULL,
  seq INT NOT NULL DEFAULT 0,
  due_on DATE NOT NULL,
  amount_cents BIGINT NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'draft',
  document_id BIGINT NOT NULL DEFAULT 0,
  source_work_order_id BIGINT NOT NULL DEFAULT 0,
  memo VARCHAR(300) NOT NULL DEFAULT '',
  posting_at DATETIME(3) NULL,
  posted_at DATETIME(3) NULL,
  posted_by INT NULL,
  created_by INT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_charges_period (lease_id, kind, period, seq),
  INDEX idx_pm_charges_scope (workspace_id, project_id, status),
  INDEX idx_pm_charges_document (document_id),
  INDEX idx_pm_charges_work_order (project_id, source_work_order_id)
);
