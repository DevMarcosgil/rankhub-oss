-- resumable
-- GoHighLevel parity W7.4 (D-A5-018, saved post searches). Additive and replay-safe: CREATE TABLE IF NOT EXISTS only, no data
-- statements, no CHARACTER SET / COLLATE (test/schema.collation.test.js).
-- social_saved_views: a named text search of the Social Planner calendar (the words typed in "Search post text"). Opening one
-- only re-runs the search; it never creates, schedules or changes a post.
CREATE TABLE IF NOT EXISTS social_saved_views (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  query VARCHAR(80) NOT NULL,
  created_by INT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_social_saved_view_name (project_id, name),
  KEY ix_social_saved_view_scope (workspace_id, project_id)
);
