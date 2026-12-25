-- R-102 RSI SEO/AEO Loop (spec: rankhub-rsi-seo-aeo-routine-spec-2026-12-20):
-- pre-registered SEO/AEO experiments. A registration is APPEND-ONLY by
-- design: the application exposes no update path for the forecast or
-- criteria columns after insert; the only post-registration write is the
-- grade (status/grade/grade_json/graded_at), recorded exactly once
-- (enforced in src/flows/rsi-seo.js appendGrade, grade IS NULL guard).
-- Findings ride the existing va_routine_findings store (migration 815);
-- the 11 R-102 finding types are check_key values, no schema change there.
-- Additive + idempotent; runs behind FLOWS_RSI_SEO_AEO (default OFF).
CREATE TABLE IF NOT EXISTS va_rsi_experiments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  experiment_key VARCHAR(191) NOT NULL,
  cadence VARCHAR(4) NULL,
  cell_key VARCHAR(120) NULL,
  service_key VARCHAR(120) NULL,
  tactic_family VARCHAR(64) NULL,
  hypothesis TEXT NOT NULL,
  forecast_json TEXT NOT NULL,
  win_criterion_json TEXT NOT NULL,
  kill_criterion_json TEXT NOT NULL,
  kill_action_json TEXT NULL,
  holdout_json TEXT NOT NULL,
  method_json TEXT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'registered',
  registered_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  due_at DATETIME(3) NULL,
  grade VARCHAR(20) NULL,
  grade_json TEXT NULL,
  graded_at DATETIME(3) NULL,
  UNIQUE KEY uq_rsi_experiment (workspace_id, project_id, experiment_key),
  INDEX idx_rsi_experiments_due (workspace_id, project_id, status, due_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
