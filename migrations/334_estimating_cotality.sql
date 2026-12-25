-- resumable
-- Insurance-class estimating (2026-11-01, Cotality Estimate parity lane; design docs/superpowers/specs/2026-11-01-rankhub-estimating-design.md).
-- Additive only. MySQL 8 and MariaDB 10.11. Money lives inside the JSON documents as integer cents (layout, totals, item data);
-- the store recomputes every total with src/field/estimating-math.js on each write, so the stored totals are a cache.
--   field_estimates        one estimate of a job: name, kind (structure | emergency | contents), status (draft | locked), revision
--                          (optimistic lock, 409 on a stale write), layout = the totals page (O&P, taxes, factors, discounts,
--                          minimum charges, coverages, deductible rule, depreciation defaults), totals + audit = computed caches.
--   field_estimate_areas   the diagram objects the quantities come from: room (L x W x H with openings), roof (a field_measures
--                          row's totals + soffit/fascia widths), exterior (typed wall area), general. quantities = computed cache.
--   field_estimate_items   the lines: data = the normalized item (description, action, quantity source, waste, four unit-price
--                          components, flags, depreciation, coverage, minimum-charge group, note); totals = computed cache.
CREATE TABLE IF NOT EXISTS field_estimates (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind VARCHAR(12) NOT NULL DEFAULT 'structure',
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  revision INT NOT NULL DEFAULT 1,
  layout JSON NOT NULL,
  totals JSON NULL,
  audit JSON NULL,
  xml_sha256 CHAR(64) NULL,
  locked_at DATETIME(3) NULL,
  locked_by INT NULL,
  deleted_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_estimates_job (workspace_id, project_id, job_id, deleted_at)
);
CREATE TABLE IF NOT EXISTS field_estimate_areas (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  estimate_id BIGINT NOT NULL,
  parent_id BIGINT NULL,
  kind VARCHAR(10) NOT NULL,
  name VARCHAR(120) NOT NULL,
  measure_id BIGINT NULL,
  geometry JSON NOT NULL,
  quantities JSON NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_estimate_areas (workspace_id, project_id, estimate_id, sort_order)
);
CREATE TABLE IF NOT EXISTS field_estimate_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  estimate_id BIGINT NOT NULL,
  area_id BIGINT NULL,
  catalog_id BIGINT NULL,
  kind VARCHAR(8) NOT NULL DEFAULT 'item',
  sort_order INT NOT NULL DEFAULT 0,
  data JSON NOT NULL,
  totals JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_estimate_items (workspace_id, project_id, estimate_id, area_id, sort_order)
);
