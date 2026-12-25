-- resumable
-- Automatic roof measure from a pin (2026-10-30, Marcos: "I just add a pin on a home and it measures the roof on its own").
-- field_measures.source gains 'auto': facets, pitch and edge types computed from the KyFromAbove LiDAR around the job's
-- pin by src/field/roof-auto.js (job field/measure-auto). An auto measure is a draft Marcos edits in the same editor and
-- finalizes as usual; it keeps source 'auto' through saves. The accuracy gate counts it (GATE_SOURCES in measure-gate.js).
-- Replay-safe: MODIFY COLUMN to the same enum is a no-op; no CHARACTER SET / COLLATE (test/schema.collation.test.js).
ALTER TABLE field_measures MODIFY COLUMN source ENUM('draw','draw+lidar','manual','import_gaf','import_eagleview','auto') NOT NULL DEFAULT 'draw';
