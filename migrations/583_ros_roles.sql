-- resumable
-- 583_ros_roles.sql (ROS role layer, 2026-12-03). Per workspace: the ROS
-- role x app permission matrix overrides (JSON per role; roles with no row use
-- the defaults in src/ui/roles.js) and which ROS role each person holds.
-- The workspace owner always holds the Owner role and is never assigned here.
-- Additive only; CREATE TABLE IF NOT EXISTS so a replay after a crash is
-- safe. Read/written by src/ui/roles.js, always scoped by workspace_id.
CREATE TABLE IF NOT EXISTS ui_ros_roles (
  workspace_id INT NOT NULL,
  role_key VARCHAR(64) NOT NULL,
  access JSON NULL,
  approvals JSON NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, role_key)
);
CREATE TABLE IF NOT EXISTS ui_ros_assignments (
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  role_key VARCHAR(64) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
);
