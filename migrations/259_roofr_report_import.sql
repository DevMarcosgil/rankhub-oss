-- resumable
-- Roofr lane 4 (2026-10-17): report depth and vendor imports. Additive and replay-safe: one ADD COLUMN per statement (the runner
-- skips a column that already exists) and one MODIFY of an ENUM to a list that already holds the old values, so a replay after a
-- crash changes nothing. MySQL 8 and MariaDB 10.11.
--   field_measures.source        gains 'import_gaf' (a GAF QuickMeasure XML file) and 'import_eagleview' (reserved; no EagleView
--                                parser exists yet, it needs a sample file). An imported measure is never 'draw' or 'draw+lidar',
--                                so the accuracy gate (GATE_SOURCES in src/field/measure-gate.js) never counts it and nothing
--                                writes accuracy='verified' on it.
--   field_measures.import_meta   JSON: vendor, file name, sha256, element counts, line types skipped. NULL for every drawn or typed measure.
--   field_measures.report_options JSON: { ventilation: true } turns the optional attic ventilation page on in the measure report. NULL = off.
--   field_proposals.report_pages JSON list of report page keys the proposal PDF includes (cover, diagram, facets, totals, structures,
--                                materials, ventilation). NULL = the standard pages, as before this migration.
-- Facet flags two_story / two_layer live inside the existing field_measures.facets JSON (no column).
ALTER TABLE field_measures MODIFY COLUMN source ENUM('draw','draw+lidar','manual','import_gaf','import_eagleview') NOT NULL DEFAULT 'draw';
ALTER TABLE field_measures ADD COLUMN import_meta JSON NULL;
ALTER TABLE field_measures ADD COLUMN report_options JSON NULL;
ALTER TABLE field_proposals ADD COLUMN report_pages JSON NULL;
