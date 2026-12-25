-- resumable
-- Estimator core (2026-10-30, Roofr parity rows RF-01..RF-03; spec docs/re/roofr/walk-2026-10-30/HOW-IT-WORKS-estimator.md).
--   field_catalog.measure_keys   the measurement fields an item sums (JSON list, all of one unit group; [] = no mapping, the
--                                quantity is typed by hand). measure_key stays as the first field (or 'each') for older
--                                readers; src/field/catalog.js itemFields keeps the two in step. Rows made before this
--                                migration get a one-element list from their key.
--   field_proposals.round_qty    the proposal's "Round quantities" switch: 1 (default) = adjusted quantity is
--                                ceil(quantity × (1 + waste)); 0 = quantity × (1 + waste) kept at 2 decimals.
-- Replay-safe: one ADD COLUMN per statement (the runner skips an existing column), the UPDATE is guarded by its WHERE;
-- no CHARACTER SET / COLLATE (test/schema.collation.test.js).
ALTER TABLE field_catalog ADD COLUMN measure_keys JSON NULL;
UPDATE field_catalog SET measure_keys = IF(measure_key = 'each', JSON_ARRAY(), JSON_ARRAY(measure_key)) WHERE measure_keys IS NULL;
ALTER TABLE field_proposals ADD COLUMN round_qty TINYINT(1) NOT NULL DEFAULT 1;
