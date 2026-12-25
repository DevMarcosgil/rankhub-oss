-- resumable
-- Plan AI analysis (2026-11-01, plan-ai-web lane A, spec docs/superpowers/specs/2026-11-01-rankhub-plan-ai-two-lanes-design.md).
-- One row per AI reading of a plan takeoff's sheets. sheet_results holds { requested, over_cap, sheets: { "<page_no>": result } } and is saved
-- after each sheet so a crashed run resumes without paying twice, and summary holds the merged text-only answer. cost_micro is millionths of a
-- dollar (tokens x dollars per million tokens), NULL when the model has no price. The AI only reports text printed on the drawing.
-- Additive only. Replay-safe: CREATE TABLE IF NOT EXISTS. No foreign keys (the repo uses none) and no charset or collation clause (test/schema.collation.test.js).
CREATE TABLE IF NOT EXISTS field_plan_analyses (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  measure_id BIGINT NOT NULL,
  question VARCHAR(500) NULL,
  status ENUM('queued','running','done','failed') NOT NULL DEFAULT 'queued',
  sheet_results JSON NULL,
  summary JSON NULL,
  model VARCHAR(80) NULL,
  input_tokens INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  cost_micro BIGINT NULL,
  error VARCHAR(500) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_plan_analyses_measure (workspace_id, measure_id, id)
);
