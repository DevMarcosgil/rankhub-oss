-- resumable
-- GoHighLevel parity W3.3 (calendar links, booking payments). Additive and replay-safe: new columns with defaults; no existing row is rewritten.
-- One ADD COLUMN per statement (the runner skips a column or key that already exists). No CHARACTER SET / COLLATE. MySQL 8 and MariaDB 10.11.
--   crm_calendar_connections.check_conflicts   1 = this connection's busy time blocks booking slots; 0 = it is only written to (GHL-061)
--   crm_calendar_connections.alerted_at        when the owner was told this connection stopped working; cleared on reconnect (D-A2-036)
--   crm_booking_pay_rules.series_pay           first = a repeating booking charges its first visit; all = every visit in one invoice (D-A2-028)
--   crm_booking_payments.visits                visits the invoice covers (1 unless the rule says all)
--   crm_booking_payments.list_total_cents      the full price of the booking before any coupon, for the balance (D-A2-102)
--   crm_booking_payments.coupon_code           the coupon the visitor used, and discount_cents what it took off (D-A2-027)
--   crm_booking_payments.balance_document_id   the invoice for the remaining balance, made by a person on the Payments tab (D-A2-102)
ALTER TABLE crm_calendar_connections ADD COLUMN check_conflicts TINYINT NOT NULL DEFAULT 1;
ALTER TABLE crm_calendar_connections ADD COLUMN alerted_at DATETIME NULL;
ALTER TABLE crm_booking_pay_rules ADD COLUMN series_pay VARCHAR(8) NOT NULL DEFAULT 'first';
ALTER TABLE crm_booking_payments ADD COLUMN visits INT NOT NULL DEFAULT 1;
ALTER TABLE crm_booking_payments ADD COLUMN list_total_cents BIGINT NULL;
ALTER TABLE crm_booking_payments ADD COLUMN coupon_code VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE crm_booking_payments ADD COLUMN discount_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_booking_payments ADD COLUMN balance_document_id BIGINT NULL;
