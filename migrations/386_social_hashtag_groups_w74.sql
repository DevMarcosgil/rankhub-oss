-- resumable
-- GoHighLevel parity W7.4 (D-A5-009, hashtag groups). Additive and replay-safe: CREATE TABLE IF NOT EXISTS only, no data
-- statements, no CHARACTER SET / COLLATE (test/schema.collation.test.js).
-- social_hashtag_groups: a named set of hashtags the Social Planner can insert into a post. Scoped by workspace and project.
-- Nothing reads this table to publish; it only fills the composer text when the author asks.
CREATE TABLE IF NOT EXISTS social_hashtag_groups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  tags VARCHAR(1000) NOT NULL,
  created_by INT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL,
  UNIQUE KEY uq_social_hashtag_group_name (project_id, name),
  KEY ix_social_hashtag_group_scope (workspace_id, project_id)
);
