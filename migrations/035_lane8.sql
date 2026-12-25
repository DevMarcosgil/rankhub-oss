-- Lane 8 (2026-10-01, HANDOFF gaps 1-5 from the Semrush trial walk).

-- Gap 1: prompts belong to a set. 'generic' = the hand-written Prompt Tracking list (every existing row),
-- 'local' = the locale prompt set generated from the project's cities/ZIPs and service terms (editable).
ALTER TABLE ai_prompts ADD COLUMN prompt_set VARCHAR(16) NOT NULL DEFAULT 'generic';

-- Gap 1: Claude classification of one stored answer (brands in order, sentiment per brand, categories,
-- business drivers). Written only when the owner presses "Classify with Claude"; read on every render at $0.
CREATE TABLE IF NOT EXISTS ai_run_analysis (
  run_id BIGINT PRIMARY KEY,
  project_id INT NOT NULL,
  data JSON NULL,
  model VARCHAR(64) NULL,
  cost DECIMAL(10,5) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ai_run_analysis_project (project_id)
);

-- Gap 1 recommendations (Claude, from the computed numbers only) and Gap 4 topic title ideas. One row per
-- (project or workspace, kind, cache key); the latest row is shown.
CREATE TABLE IF NOT EXISTS lane8_notes (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  kind VARCHAR(24) NOT NULL,
  cache_key VARCHAR(191) NOT NULL DEFAULT '',
  body MEDIUMTEXT NULL,
  input JSON NULL,
  model VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_lane8_notes (workspace_id, kind, cache_key, id)
);

-- Gap 2: the weekly task list fed by opportunity scoring (max 5 per project per ISO week, enforced in code).
CREATE TABLE IF NOT EXISTS weekly_tasks (
  id INT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  week_start DATE NOT NULL,
  page VARCHAR(1024) NULL,
  change_text VARCHAR(500) NOT NULL,
  keyword VARCHAR(255) NULL,
  expected_effect VARCHAR(500) NULL,
  owner VARCHAR(120) NULL,
  gate VARCHAR(500) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'planned',
  score DECIMAL(12,2) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL,
  INDEX idx_weekly_tasks (project_id, week_start)
);
