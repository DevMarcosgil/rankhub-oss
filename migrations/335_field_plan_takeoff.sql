-- resumable
-- Plan takeoff from PDF (2026-10-31, Bluebeam Revu parity lane 1, spec docs/superpowers/specs/2026-10-31-rankhub-plan-takeoff-design.md 5.3).
-- A plan measure is a field_measures row with source 'plan'. Its sheets are field_plan_pages (one per PDF page, rasterised by the
-- plan-raster job) and its takeoff marks are field_plan_markups (length, area, count). Vertices are stored in PDF points, so the page
-- scale plus vertices_pt are the truth and value_ft / value_sqft / count_n are derived caches.
-- field_measure_drafts.payload holds the whole-measure plan draft (facets and edges stay [] for plan drafts).
-- Additive only. Replay-safe: CREATE TABLE IF NOT EXISTS, MODIFY COLUMN to the same enum, one ADD COLUMN per statement (the runner
-- skips a column that exists). No foreign keys (the repo uses none) and no CHARACTER SET / COLLATE (test/schema.collation.test.js).
ALTER TABLE field_measures MODIFY COLUMN source ENUM('draw','draw+lidar','manual','import_gaf','import_eagleview','auto','plan') NOT NULL DEFAULT 'draw';
ALTER TABLE field_measures ADD COLUMN plan JSON NULL;
ALTER TABLE field_measure_drafts ADD COLUMN payload JSON NULL;
CREATE TABLE IF NOT EXISTS field_plan_pages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  measure_id BIGINT NOT NULL,
  document_id BIGINT NOT NULL,
  page_no INT NOT NULL,
  crop_box JSON NULL,
  width_pt DECIMAL(10,2) NULL,
  height_pt DECIMAL(10,2) NULL,
  rotation SMALLINT NOT NULL DEFAULT 0,
  raster_key VARCHAR(190) NULL,
  raster_px_per_pt DECIMAL(10,6) NULL,
  thumb_key VARCHAR(190) NULL,
  pdf_viewports JSON NULL,
  scale JSON NULL,
  status ENUM('queued','ready','failed') NOT NULL DEFAULT 'queued',
  error VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_plan_page (measure_id, page_no),
  INDEX idx_plan_pages_scope (workspace_id, project_id)
);
CREATE TABLE IF NOT EXISTS field_plan_markups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  measure_id BIGINT NOT NULL,
  page_id BIGINT NOT NULL,
  type ENUM('length','area','count') NOT NULL,
  subject VARCHAR(120) NOT NULL DEFAULT '',
  label VARCHAR(200) NULL,
  color CHAR(7) NOT NULL DEFAULT '#2563eb',
  vertices_pt JSON NOT NULL,
  value_ft DECIMAL(12,3) NULL,
  value_sqft DECIMAL(12,3) NULL,
  count_n INT NULL,
  appearance JSON NULL,
  author_user_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at DATETIME(3) NULL,
  INDEX idx_plan_markups_page (measure_id, page_id)
);
