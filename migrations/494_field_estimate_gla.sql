-- resumable
-- Square footage report (GLA), 2026-11-14: the person's choices for one estimate's floor plans, as JSON
-- { rooms: { <area_id>: true|false (living area) }, plans: { <plan id>: true|false (below grade) } }. A room or plan with no choice uses the
-- default from its name (src/field/gla-math.js). The numbers themselves are never stored; they are computed from the saved sketches.
CREATE TABLE IF NOT EXISTS field_estimate_gla (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  estimate_id BIGINT NOT NULL,
  data JSON NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_estimate_gla (estimate_id),
  INDEX idx_field_estimate_gla (workspace_id, project_id)
);
