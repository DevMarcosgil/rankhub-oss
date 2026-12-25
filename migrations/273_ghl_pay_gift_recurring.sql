-- GHL parity lane 6 (2026-10-19), Payments native parts: gift card balances and recurring invoice schedules. Nothing is charged.
--   crm_gift_cards           a stored balance in integer cents with a code, an optional holder and an optional last day. status active or void.
--                            The code is unique per project. Redeeming one against an invoice writes a manual payment (method giftcard).
--   crm_gift_card_ledger     every change to a balance: issue, redeem, restore (a redeemed payment was reversed) and void. balance_after_cents is
--                            the balance once the row applied, request_key makes a repeated redeem click a no-op.
--   crm_invoice_schedules    a template invoice repeated every N weeks or months. next_run_on is the next day a draft is due, runs counts drafts
--                            made, ends_on and max_runs stop it. auto_issue off leaves each one a draft for a person to check.
--   crm_invoice_schedule_runs  one row per (schedule, day) so a repeated run makes no second invoice.
-- resumable
CREATE TABLE IF NOT EXISTS crm_gift_cards (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  code VARCHAR(14) NOT NULL,
  contact_id BIGINT NULL,
  note VARCHAR(200) NOT NULL DEFAULT '',
  issued_cents BIGINT NOT NULL,
  balance_cents BIGINT NOT NULL,
  expires_on DATE NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_gift_code (project_id, code),
  INDEX idx_crm_gift (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS crm_gift_card_ledger (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  card_id BIGINT NOT NULL,
  kind VARCHAR(8) NOT NULL,
  amount_cents BIGINT NOT NULL,
  balance_after_cents BIGINT NOT NULL,
  document_id BIGINT NULL,
  payment_id BIGINT NULL,
  request_key CHAR(36) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_gift_ledger_key (card_id, request_key),
  INDEX idx_crm_gift_ledger (workspace_id, project_id, card_id, id),
  INDEX idx_crm_gift_ledger_pay (workspace_id, payment_id)
);
CREATE TABLE IF NOT EXISTS crm_invoice_schedules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  template_document_id BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  interval_unit VARCHAR(8) NOT NULL,
  interval_count INT NOT NULL DEFAULT 1,
  anchor_day INT NOT NULL DEFAULT 1,
  next_run_on DATE NOT NULL,
  ends_on DATE NULL,
  max_runs INT NULL,
  runs INT NOT NULL DEFAULT 0,
  due_days INT NOT NULL DEFAULT 14,
  auto_issue TINYINT NOT NULL DEFAULT 0,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  last_document_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_sched (workspace_id, project_id, status, next_run_on)
);
CREATE TABLE IF NOT EXISTS crm_invoice_schedule_runs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  schedule_id BIGINT NOT NULL,
  run_on DATE NOT NULL,
  document_id BIGINT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_sched_run (schedule_id, run_on),
  INDEX idx_crm_sched_run (workspace_id, project_id, schedule_id)
);
