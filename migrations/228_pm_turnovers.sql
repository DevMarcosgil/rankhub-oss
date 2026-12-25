-- 228_pm_turnovers.sql (realty field RF4, 2026-10-11): unit turnovers and their deposit deductions.
-- Spec: docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md, Data model row "218_pm_turnovers"
-- (shipped as 228 beside 227), Flow 2, route 8. Each turnover is one Turn job (field_jobs type 'Turn') on the Turn board,
-- the card's status is the turnover's status. Deductions are the evidence for the deposit; the posting is Books' (Decision 7).
-- resumable
-- pm_turnovers.status                 notice | vacant | make_ready | ready | leased
-- pm_turnovers.lease_id               the lease that ends, 0 = none (opened by hand in RF4)
-- pm_turnovers.target_ready_on        NULL = no target typed (RankHub invents no deadline)
-- pm_turnovers.ready_at               when the card reached Ready, NULL = not yet or moved back
-- pm_deposit_deductions.amount_cents  BIGINT cents, more than zero
-- pm_deposit_deductions.photo_id      a field_photos row on a job of the same unit, NULL = none
-- pm_deposit_deductions.inspection_item_id   a field_checklist_items row of an inspection of the same unit, NULL = none
-- No UNIQUE key. No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying the file is a no-op
CREATE TABLE IF NOT EXISTS pm_turnovers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  unit_id BIGINT NOT NULL,
  lease_id BIGINT NOT NULL DEFAULT 0,
  move_out_on DATE NOT NULL,
  target_ready_on DATE NULL,
  job_id BIGINT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'notice',
  ready_at DATETIME(3) NULL,
  created_by INT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_pm_turnovers_scope (workspace_id, project_id, status),
  INDEX idx_pm_turnovers_unit (project_id, unit_id, status),
  INDEX idx_pm_turnovers_job (job_id)
);
CREATE TABLE IF NOT EXISTS pm_deposit_deductions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  turnover_id BIGINT NOT NULL,
  text VARCHAR(300) NOT NULL,
  amount_cents BIGINT NOT NULL,
  photo_id BIGINT NULL,
  inspection_item_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_pm_deposit_deductions_turnover (turnover_id, id),
  INDEX idx_pm_deposit_deductions_scope (workspace_id, project_id)
);
