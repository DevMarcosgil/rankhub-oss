-- resumable
-- GoHighLevel parity W6.2 (gift cards, coupon targeting and product tools). Additive and replay-safe: new nullable columns and one
-- column with a default, no existing row is rewritten. One ADD COLUMN per statement (the runner skips a column that already exists).
--   crm_products.cost_cents   what the product costs you, for the margin figure (D-A6-036). NULL = not entered.
--   crm_prices.cost_cents     the same for one catalog price (a variant) (D-A6-036).
--   crm_coupons.price_ids     JSON list of catalog price ids the coupon is limited to, beside product_ids (GHL-160).
--   crm_documents.coupon_prices   the price ids frozen on the document when the coupon was applied (GHL-160).
--   crm_orders.gift_cents     how much of the order a gift card paid at checkout (D-A6-039).
--   crm_orders.pay_method     online (the processor) or manual (pay later; staff collect and mark it paid) (D-A6-018).
--   crm_pay_options.allow_pay_later   1 lets an order form offer "pay later" (D-A6-018). Default 0: off.
ALTER TABLE crm_products ADD COLUMN cost_cents BIGINT NULL;
ALTER TABLE crm_prices ADD COLUMN cost_cents BIGINT NULL;
ALTER TABLE crm_coupons ADD COLUMN price_ids TEXT NULL;
ALTER TABLE crm_documents ADD COLUMN coupon_prices TEXT NULL;
ALTER TABLE crm_orders ADD COLUMN gift_cents BIGINT NOT NULL DEFAULT 0;
ALTER TABLE crm_orders ADD COLUMN pay_method VARCHAR(10) NOT NULL DEFAULT 'online';
ALTER TABLE crm_pay_options ADD COLUMN allow_pay_later TINYINT NOT NULL DEFAULT 0;
