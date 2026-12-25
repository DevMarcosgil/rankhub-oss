-- resumable
-- GHL parity lane A (2026-11-13). Additive; every new column starts empty, so nothing changes until an owner fills it in.
--   crm_payment_settings.pay_redirect_url  D-A1-147: the business's own page a customer is sent to after paying an invoice
--                                          (CRM_PAY_REDIRECT=1). NULL = the invoice page, as before.
--   crm_payment_settings.fee_label / fee_percent_bp / fee_fixed_cents  GHL-170: the project's service fee rule, applied to a draft
--                                          invoice or estimate by a button (CRM_INVOICE_SERVICE_FEE=1). NULL = no fee rule; no price is
--                                          ever filled in for the owner.
--   crm_document_lines.is_fee              GHL-170: 1 = the service fee line, so applying the fee again replaces it instead of adding a second
ALTER TABLE crm_payment_settings ADD COLUMN pay_redirect_url VARCHAR(500) NULL;
ALTER TABLE crm_payment_settings ADD COLUMN fee_label VARCHAR(80) NULL;
ALTER TABLE crm_payment_settings ADD COLUMN fee_percent_bp INT NULL;
ALTER TABLE crm_payment_settings ADD COLUMN fee_fixed_cents BIGINT NULL;
ALTER TABLE crm_document_lines ADD COLUMN is_fee TINYINT NOT NULL DEFAULT 0;
