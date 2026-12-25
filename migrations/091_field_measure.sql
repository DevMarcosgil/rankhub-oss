-- resumable
-- Roof measures (2026-10-04, Roofr lane, spec 2026-10-03-roofr-chain-design Stage A; shapes in 2026-10-04-roofr-contracts §4).
-- One job holds many measures; a proposal later freezes one. A measure is drawn on KyFromAbove imagery (source 'draw'),
-- drawn and then fitted by the LiDAR job ('draw+lidar'), or typed ('manual'). facets/edges/totals are JSON exactly as the
-- contract shapes them; totals are recomputed by src/field/measure.js on every save from src/field/geometry.js, never trusted
-- from the browser. accuracy stays 'unverified' until scripts/measure-gate.mjs passes the four benchmark roofs; nothing in
-- the app writes 'verified'. pitch_job_id points at the jobs row of the last field/measure-pitch request so the page can
-- show its state; pitch_note is that job's one-line outcome. drive_file_id stays NULL until a shared Drive client exists.
CREATE TABLE IF NOT EXISTS field_measures (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  source ENUM('draw','draw+lidar','manual') NOT NULL DEFAULT 'draw',
  status ENUM('draft','final') NOT NULL DEFAULT 'draft',
  imagery_id VARCHAR(80) NULL,
  imagery_date DATE NULL,
  facets JSON NOT NULL,
  edges JSON NOT NULL,
  totals JSON NOT NULL,
  accuracy ENUM('unverified','verified') NOT NULL DEFAULT 'unverified',
  waste_pct_recommended DECIMAL(5,2) NULL,
  pdf_path VARCHAR(255) NULL,
  drive_file_id VARCHAR(80) NULL,
  pitch_job_id BIGINT NULL,
  pitch_note VARCHAR(255) NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_measures_job (job_id, id),
  INDEX idx_field_measures_scope (workspace_id, project_id, status)
);
