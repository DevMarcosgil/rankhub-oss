-- GHL parity wave 2, lane 10 (2026-10-19): native memberships, part 3 - communities.
--   mem_groups          a community group. access: open (any member may join), invite (staff or a workflow adds them), paid (needs an active grant of
--                       offer_id). Archived groups stay readable to staff.
--   mem_channels        a channel inside a group; private = only the members named in mem_channel_members (staff and moderators always see it).
--   mem_group_members   membership with role member | moderator, status active | revoked, and the points and level the leaderboard reads.
--   mem_posts / mem_comments   discussion. status visible | pending | hidden | removed. A member post shows at once unless the group holds posts for review.
--   mem_reactions       one like per member per post or comment.
--   mem_reports         a member report of a post or comment, handled by staff or a moderator (actioned | dismissed).
--   mem_points          the points ledger. A like earns the author points once (group + member + reason + ref is unique), so a repeated tap never double counts.
--   mem_unlock_rules    "members of this group get this offer" at a level (1 = on joining); the offer's courses open for them.
--   mem_offer_groups    groups an offer includes (a paid group is opened by the offer grant).
-- resumable
CREATE TABLE IF NOT EXISTS mem_groups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(160) NOT NULL,
  description TEXT NULL,
  access VARCHAR(8) NOT NULL DEFAULT 'open',
  offer_id BIGINT NULL,
  accent VARCHAR(7) NOT NULL DEFAULT '#1f3a5f',
  banner_url VARCHAR(500) NULL,
  hold_posts TINYINT NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_groups (workspace_id, project_id, status)
);
CREATE TABLE IF NOT EXISTS mem_channels (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  private TINYINT NOT NULL DEFAULT 0,
  position INT NOT NULL DEFAULT 0,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_channels (workspace_id, project_id, group_id, position)
);
CREATE TABLE IF NOT EXISTS mem_group_members (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  role VARCHAR(10) NOT NULL DEFAULT 'member',
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  points INT NOT NULL DEFAULT 0,
  level INT NOT NULL DEFAULT 1,
  joined_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_group_members (group_id, member_id),
  INDEX idx_mem_group_members (workspace_id, project_id, group_id, status, points)
);
CREATE TABLE IF NOT EXISTS mem_channel_members (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  channel_id BIGINT NOT NULL,
  group_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'active',
  granted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_channel_members (channel_id, member_id),
  INDEX idx_mem_channel_members (workspace_id, project_id, group_id, member_id)
);
CREATE TABLE IF NOT EXISTS mem_posts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  channel_id BIGINT NOT NULL,
  member_id BIGINT NULL,
  staff_user_id INT NULL,
  title VARCHAR(160) NULL,
  body TEXT NOT NULL,
  pinned TINYINT NOT NULL DEFAULT 0,
  status VARCHAR(10) NOT NULL DEFAULT 'visible',
  like_count INT NOT NULL DEFAULT 0,
  comment_count INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_posts (workspace_id, project_id, group_id, channel_id, status, created_at)
);
CREATE TABLE IF NOT EXISTS mem_comments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  post_id BIGINT NOT NULL,
  parent_id BIGINT NULL,
  member_id BIGINT NULL,
  staff_user_id INT NULL,
  body TEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'visible',
  like_count INT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mem_comments (workspace_id, project_id, post_id, status, created_at)
);
CREATE TABLE IF NOT EXISTS mem_reactions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  target_kind VARCHAR(8) NOT NULL,
  target_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_reactions (target_kind, target_id, member_id),
  INDEX idx_mem_reactions (workspace_id, project_id, member_id)
);
CREATE TABLE IF NOT EXISTS mem_reports (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  target_kind VARCHAR(8) NOT NULL,
  target_id BIGINT NOT NULL,
  reporter_member_id BIGINT NOT NULL,
  reason VARCHAR(300) NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'open',
  handled_by VARCHAR(40) NULL,
  handled_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_reports (target_kind, target_id, reporter_member_id),
  INDEX idx_mem_reports (workspace_id, project_id, group_id, status)
);
CREATE TABLE IF NOT EXISTS mem_points (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  member_id BIGINT NOT NULL,
  points INT NOT NULL,
  reason VARCHAR(20) NOT NULL,
  ref_kind VARCHAR(8) NOT NULL DEFAULT '',
  ref_id BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_points (group_id, member_id, reason, ref_kind, ref_id),
  INDEX idx_mem_points (workspace_id, project_id, group_id, member_id)
);
CREATE TABLE IF NOT EXISTS mem_unlock_rules (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  group_id BIGINT NOT NULL,
  offer_id BIGINT NOT NULL,
  min_level INT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_mem_unlock_rules (group_id, offer_id),
  INDEX idx_mem_unlock_rules (workspace_id, project_id, group_id)
);
CREATE TABLE IF NOT EXISTS mem_offer_groups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  offer_id BIGINT NOT NULL,
  group_id BIGINT NOT NULL,
  UNIQUE KEY uq_mem_offer_groups (offer_id, group_id),
  INDEX idx_mem_offer_groups (workspace_id, project_id, group_id)
);
