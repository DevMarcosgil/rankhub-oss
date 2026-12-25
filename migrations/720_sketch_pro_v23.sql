-- Migration 720: Sketch Pro v2.3 persistence (field_estimate_sketches)
-- Stores full Sketch Pro JSON (levels, rooms, openings, fixtures, wet zones,
-- moisture readings, photo pins, blueprint calibration, scope assemblies)
-- scoped strictly by (project_id, estimate_id). MariaDB 10.6+ DDL, idempotent.

CREATE TABLE IF NOT EXISTS field_estimate_sketches (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  project_id BIGINT UNSIGNED NOT NULL,
  estimate_id BIGINT UNSIGNED NOT NULL,
  schema_version VARCHAR(32) NOT NULL DEFAULT 'sketch-pro-2.3',
  payload_json LONGTEXT NOT NULL,
  updated_by VARCHAR(120) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_sketch_project_estimate (project_id, estimate_id),
  KEY idx_sketch_estimate (estimate_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
