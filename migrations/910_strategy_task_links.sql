-- Strategy→Tasks execution bridge (2026-12-20, Claude): one link row per strategy move that has been
-- turned into a real Tasks-app task. The task itself lives in crm_tasks — the store the ROS Tasks app
-- (/ros/tasks, src/ros/ros-tasks-plugin.js) and Classic Tasks both read and write.
-- A link table, not a new column: crm_tasks' own link columns are job/contact/deal/company/document/
-- note/parent, each validated by the Tasks engine, and none of them is a strategy move; strategy_moves
-- has no spare column either — its JSON fields (objective, resolution) are game state that spawning
-- must never touch. The UNIQUE key per move is the idempotency backstop: a second spawn finds the
-- existing link and returns the existing task instead of creating a duplicate.
-- Number: 908, next free on main at build time (907 was taken by the unmerged gap4 experiment-tracker
-- branch; renumber at merge if that lands first).
CREATE TABLE IF NOT EXISTS strategy_task_links (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  vertical VARCHAR(12) NOT NULL,
  move_id INT UNSIGNED NOT NULL,
  task_id BIGINT NOT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_strategy_task_link_move (workspace_id, project_id, move_id),
  KEY idx_strategy_task_link_task (workspace_id, project_id, task_id)
) ENGINE=InnoDB;
