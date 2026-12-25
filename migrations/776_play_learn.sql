-- resumable
-- Synthetic exercises only. One current run per course and signed-in learner.
-- Progress is a bounded, versioned document. Team summaries are opt-in.
CREATE TABLE IF NOT EXISTS ros_learning_records (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  user_id INT NOT NULL,
  track VARCHAR(16) NOT NULL,
  revision INT UNSIGNED NOT NULL DEFAULT 0,
  progress JSON NOT NULL,
  sharing TINYINT UNSIGNED NOT NULL DEFAULT 0,
  target_day DATE NULL,
  changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,user_id,track),
  KEY learning_cohort (workspace_id,project_id,sharing,user_id,track)
) ENGINE=InnoDB;
