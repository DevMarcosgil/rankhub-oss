-- Roofr walk lane K (RX-w4-08, 09, 11): default memo and footer for new invoices, and per-invoice choices about which
-- columns the customer's copy prints. Additive only; one ADD COLUMN per statement, no charset or collation.
ALTER TABLE crm_payment_settings ADD default_memo VARCHAR(2000) NOT NULL DEFAULT '';
ALTER TABLE crm_payment_settings ADD default_footer VARCHAR(2000) NOT NULL DEFAULT '';
ALTER TABLE crm_documents ADD view_quantity TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_documents ADD view_prices TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_documents ADD view_total TINYINT NOT NULL DEFAULT 1;
