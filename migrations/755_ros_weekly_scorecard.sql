-- resumable
-- Effective-dated goals, explained owner corrections and follow-ups.
-- Source jobs, opportunities and timecards stay in their original tables.
CREATE TABLE IF NOT EXISTS ros_weekly_scorecard_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  metric_key VARCHAR(24) NOT NULL,
  week_start DATE NOT NULL,
  sequence_no INT NOT NULL,
  kind VARCHAR(20) NOT NULL,
  details TEXT NOT NULL,
  actor_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_weekly_metric_event (workspace_id,project_id,metric_key,sequence_no),
  INDEX idx_weekly_metric_date (workspace_id,project_id,week_start,id)
) ENGINE=InnoDB;
