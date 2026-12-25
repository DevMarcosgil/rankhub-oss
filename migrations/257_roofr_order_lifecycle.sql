-- resumable
-- Roofr lane 2 (2026-10-17): material orders as a real record. Additive except two data statements guarded by their own WHERE,
-- so a replay after a crash is safe. One ADD COLUMN per statement (the runner skips a column that already exists).
-- MySQL 8 and MariaDB 10.11.
--   field_material_orders.status      draft -> sent -> confirmed -> delivered -> invoiced. The old 'ordered' value is the same
--                                     step as 'sent' and is rewritten below; its ordered_at becomes sent_at (ordered_at stays,
--                                     the app keeps it equal to sent_at).
--   field_material_orders.sent_at / confirmed_at / invoiced_at   when each step was reached (NULL = not reached).
--   field_material_orders.supplier_ref  the supplier's own PO or confirmation number, typed by the user.
--   field_material_orders.proposal_id   now NULL-able: an order can start from a job and a measure with no signed proposal.
--                                     The unique key on proposal_id stays (one order per proposal; many NULLs are allowed).
--   field_material_orders.measure_id    the measure a job-only order was scaled to (NULL when it came from a proposal).
--   field_ap.material_order_id          the order an A/P bill was posted from when the order was set to invoiced; the app
--                                     posts bills for an order only while none exist, which makes the posting once-only.
ALTER TABLE field_material_orders MODIFY COLUMN proposal_id BIGINT NULL;
ALTER TABLE field_material_orders ADD COLUMN sent_at DATETIME NULL;
ALTER TABLE field_material_orders ADD COLUMN confirmed_at DATETIME NULL;
ALTER TABLE field_material_orders ADD COLUMN invoiced_at DATETIME NULL;
ALTER TABLE field_material_orders ADD COLUMN supplier_ref VARCHAR(80) NULL;
ALTER TABLE field_material_orders ADD COLUMN measure_id BIGINT NULL;
ALTER TABLE field_ap ADD COLUMN material_order_id BIGINT NULL;
CREATE INDEX idx_field_ap_material_order ON field_ap (material_order_id);
UPDATE field_material_orders SET sent_at = ordered_at WHERE sent_at IS NULL AND ordered_at IS NOT NULL;
UPDATE field_material_orders SET status = 'sent' WHERE status = 'ordered';
