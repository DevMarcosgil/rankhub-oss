-- GHL parity wave 2, lane 17 (2026-10-19), Payments part 2: payment at booking, setup fees and auto-pay on recurring invoices, late fees,
-- and recurring products in documents. Money is integer cents. Nothing charges until the processor is on.
--   crm_booking_pay_rules   per calendar: off, a fixed deposit, a percent deposit or the full price; price_seat_cents is the price of one seat.
--   crm_booking_payments    one per appointment that owes money: its invoice, the amount, and pending | paid | expired | canceled.
--   crm_invoice_schedules   setup_fee_* (added to the first invoice only) and autopay (charge the saved card when each invoice is issued).
--   crm_pay_options         late fee rules: fixed or percent of the balance, after a grace period, repeated, up to a maximum.
--   crm_late_fee_log        one row per (invoice, nth fee): a repeated run adds nothing. The fee itself is a separate invoice.
--   crm_doc_recurring       a recurring price on an invoice line, and the subscription started once that invoice is paid.
-- resumable
ALTER TABLE crm_invoice_schedules ADD COLUMN setup_fee_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_invoice_schedules ADD COLUMN setup_fee_text VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE crm_invoice_schedules ADD COLUMN autopay TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_pay_options ADD COLUMN late_fee_kind VARCHAR(8) NOT NULL DEFAULT 'off';
ALTER TABLE crm_pay_options ADD COLUMN late_fee_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_pay_options ADD COLUMN late_fee_bp INT NOT NULL DEFAULT 0;
ALTER TABLE crm_pay_options ADD COLUMN late_fee_grace_days INT NOT NULL DEFAULT 7;
ALTER TABLE crm_pay_options ADD COLUMN late_fee_repeat_days INT NOT NULL DEFAULT 0;
ALTER TABLE crm_pay_options ADD COLUMN late_fee_max INT NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS crm_booking_pay_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  calendar_id BIGINT NOT NULL,
  mode VARCHAR(16) NOT NULL DEFAULT 'off',
  price_seat_cents BIGINT NOT NULL DEFAULT 0,
  deposit_cents BIGINT NOT NULL DEFAULT 0,
  percent_bp INT NOT NULL DEFAULT 0,
  hold_minutes INT NOT NULL DEFAULT 30,
  label VARCHAR(80) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_booking_rule (calendar_id),
  INDEX idx_crm_booking_rules (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS crm_booking_payments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  appointment_id BIGINT NOT NULL,
  calendar_id BIGINT NOT NULL,
  document_id BIGINT NULL,
  seats INT NOT NULL DEFAULT 1,
  amount_cents BIGINT NOT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'pending',
  expires_at DATETIME NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_booking_payment (appointment_id),
  INDEX idx_crm_booking_payments (workspace_id, project_id, status, expires_at),
  INDEX idx_crm_booking_payment_doc (workspace_id, document_id)
);
CREATE TABLE IF NOT EXISTS crm_late_fee_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  seq INT NOT NULL,
  fee_document_id BIGINT NULL,
  fee_cents BIGINT NOT NULL,
  applied_on DATE NOT NULL,
  UNIQUE KEY uq_crm_late_fee (document_id, seq),
  INDEX idx_crm_late_fee (workspace_id, project_id, document_id)
);
CREATE TABLE IF NOT EXISTS crm_doc_recurring (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  document_id BIGINT NOT NULL,
  line_id BIGINT NOT NULL,
  subscription_id BIGINT NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'pending',
  note VARCHAR(300) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_doc_recurring_line (line_id),
  INDEX idx_crm_doc_recurring (workspace_id, project_id, document_id)
);
