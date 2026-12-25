-- 172_books_posting_links.sql (Books P2 ledger core, 2026-10-07). Spec: docs/superpowers/specs/2026-10-07-books-app-design.md
-- ("Data model" 172). Columns the ledger and the later Books PRs read on existing money tables. All nullable or with a
-- default, so every existing row and every existing INSERT keeps working; nothing here is in a UNIQUE key.
-- resumable
-- field_ap                due_date, vendor_id, account_id (expense), receipt_id, kind bill|credit, approval
--                         none|pending|approved|rejected, paid_method, paid_bank_account_id, billed_document_id.
--                         paid_at / paid_cents stay (migrations/121).
-- field_company_expenses  the same, plus paid_at / paid_cents (paid on entry posts [both] Dr expense, Cr bank).
-- field_costs             account_id, billed_document_id.     field_time_entries  billed_document_id.
-- crm_documents           reminders_off, viewed_at, statement_id.   crm_document_lines  income_account_id.
-- crm_products            income_account_id, tax_category materials|labor|service|goods (NULL = not categorized).
-- crm_manual_payments     deposit_id.   crm_tax_rates  agency, filing monthly|quarterly|annual.
-- field_ar                account_id, gross_cents, split_cents, referral_cents (amount_cents stays the net).
-- One ADD COLUMN per statement (the runner skips one that exists). No CHARACTER SET / COLLATE.
ALTER TABLE field_ap ADD COLUMN due_date DATE NULL;
ALTER TABLE field_ap ADD COLUMN vendor_id BIGINT NULL;
ALTER TABLE field_ap ADD COLUMN account_id BIGINT NULL;
ALTER TABLE field_ap ADD COLUMN receipt_id BIGINT NULL;
ALTER TABLE field_ap ADD COLUMN kind VARCHAR(8) NOT NULL DEFAULT 'bill';
ALTER TABLE field_ap ADD COLUMN approval VARCHAR(10) NOT NULL DEFAULT 'none';
ALTER TABLE field_ap ADD COLUMN paid_method VARCHAR(10) NULL;
ALTER TABLE field_ap ADD COLUMN paid_bank_account_id BIGINT NULL;
ALTER TABLE field_ap ADD COLUMN billed_document_id BIGINT NULL;
ALTER TABLE field_company_expenses ADD COLUMN due_date DATE NULL;
ALTER TABLE field_company_expenses ADD COLUMN vendor_id BIGINT NULL;
ALTER TABLE field_company_expenses ADD COLUMN account_id BIGINT NULL;
ALTER TABLE field_company_expenses ADD COLUMN receipt_id BIGINT NULL;
ALTER TABLE field_company_expenses ADD COLUMN kind VARCHAR(8) NOT NULL DEFAULT 'bill';
ALTER TABLE field_company_expenses ADD COLUMN approval VARCHAR(10) NOT NULL DEFAULT 'none';
ALTER TABLE field_company_expenses ADD COLUMN paid_method VARCHAR(10) NULL;
ALTER TABLE field_company_expenses ADD COLUMN paid_bank_account_id BIGINT NULL;
ALTER TABLE field_company_expenses ADD COLUMN billed_document_id BIGINT NULL;
ALTER TABLE field_company_expenses ADD COLUMN paid_at DATE NULL;
ALTER TABLE field_company_expenses ADD COLUMN paid_cents BIGINT NULL;
ALTER TABLE field_costs ADD COLUMN account_id BIGINT NULL;
ALTER TABLE field_costs ADD COLUMN billed_document_id BIGINT NULL;
ALTER TABLE field_time_entries ADD COLUMN billed_document_id BIGINT NULL;
ALTER TABLE crm_documents ADD COLUMN reminders_off TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_documents ADD COLUMN viewed_at DATETIME NULL;
ALTER TABLE crm_documents ADD COLUMN statement_id BIGINT NULL;
ALTER TABLE crm_document_lines ADD COLUMN income_account_id BIGINT NULL;
ALTER TABLE crm_products ADD COLUMN income_account_id BIGINT NULL;
ALTER TABLE crm_products ADD COLUMN tax_category VARCHAR(10) NULL;
ALTER TABLE crm_manual_payments ADD COLUMN deposit_id BIGINT NULL;
ALTER TABLE crm_tax_rates ADD COLUMN agency VARCHAR(60) NOT NULL DEFAULT '';
ALTER TABLE crm_tax_rates ADD COLUMN filing VARCHAR(10) NOT NULL DEFAULT 'monthly';
ALTER TABLE field_ar ADD COLUMN account_id BIGINT NULL;
ALTER TABLE field_ar ADD COLUMN gross_cents BIGINT NULL;
ALTER TABLE field_ar ADD COLUMN split_cents BIGINT NULL;
ALTER TABLE field_ar ADD COLUMN referral_cents BIGINT NULL;
