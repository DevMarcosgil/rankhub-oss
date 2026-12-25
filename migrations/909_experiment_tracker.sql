-- Marketing experiment tracker (gap item #4, Dec 20, 2026): one experiment
-- row per hypothesis run against a REAL strategy_campaigns campaign.
-- strategy_campaign_events cannot hold these: its primary key is
-- (workspace, project, campaign, revision) — one journal row per campaign
-- revision, append-only — while an experiment is an editable record with
-- its own lifecycle (planned/running/decided), its own declared metric and
-- threshold, and round-range pointers into one (or two, with a control)
-- campaigns' rounds_json. Results are NOT stored: they are computed on read
-- from the campaigns' real rounds, so a corrected round corrects the result.
-- Additive + idempotent; behind EXPERIMENT_TRACKER (default OFF).
CREATE TABLE IF NOT EXISTS strategy_experiments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  campaign_id INT UNSIGNED NOT NULL,
  control_campaign_id INT UNSIGNED NULL,
  vertical VARCHAR(12) NOT NULL,
  hypothesis VARCHAR(500) NOT NULL,
  variable_kind VARCHAR(16) NOT NULL,
  variable_label VARCHAR(240) NOT NULL,
  baseline_from INT UNSIGNED NOT NULL,
  baseline_to INT UNSIGNED NOT NULL,
  test_from INT UNSIGNED NOT NULL,
  test_to INT UNSIGNED NOT NULL,
  metric VARCHAR(16) NOT NULL,
  threshold BIGINT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'planned',
  owner_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY experiment_book (workspace_id,project_id,vertical,id),
  KEY experiment_campaign (workspace_id,project_id,campaign_id)
) ENGINE=InnoDB;
