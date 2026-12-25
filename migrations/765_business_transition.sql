-- resumable
-- Revisions use the existing per-business journey lock. Entries are metadata
-- only. No source files, accounting entries, account rights or transfers.
CREATE TABLE IF NOT EXISTS business_transition_entries (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  entry_id INT UNSIGNED NOT NULL,
  revision INT UNSIGNED NOT NULL,
  kind VARCHAR(24) NOT NULL,
  payload JSON NOT NULL,
  actor_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id,project_id,entry_id,revision)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS ros_board_decision_notes (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  item_id INT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  brief JSON NOT NULL,
  PRIMARY KEY (workspace_id,project_id,item_id,revision)
) ENGINE=InnoDB;
