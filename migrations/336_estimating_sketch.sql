-- resumable
-- Estimate sketch editor (2026-11-01, spec docs/superpowers/specs/2026-11-01-rankhub-sketch-editor-design.md, PR A).
-- A sketch is the drawing document of an estimate: one floor plan and one roof plan per estimate. `data` holds the wire rows
-- (markups: [{ id, type 'area', vertices_pt, appearance: { closed, seg_tags, attrs } }], units, grid_ft). Every closed room or roof
-- face in it is also a field_estimate_areas row (geometry.shape_id = the markup id), so Lines, Recap, Totals and XML read areas as before.
-- Additive only. Replay-safe: CREATE TABLE IF NOT EXISTS. No foreign keys (the repo uses none), no CHARACTER SET / COLLATE.
CREATE TABLE IF NOT EXISTS field_estimate_sketches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  estimate_id BIGINT NOT NULL,
  kind ENUM('floor','roof') NOT NULL,
  data JSON NOT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_estimate_sketch (estimate_id, kind),
  INDEX idx_field_estimate_sketches (workspace_id, project_id, estimate_id)
);
