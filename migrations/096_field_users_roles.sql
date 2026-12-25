-- resumable
-- Users, roles, groups, job assignment and collaborators for the Jobs lane (2026-10-04; the CompanyCam rows
-- "Permission roles", "User Groups", "Assigning users to projects", "Invite / deactivate / reactivate users" and
-- "Collaborators"). There is ONE user table: `users` (one login = one workspace, users.role = owner | admin |
-- member | viewer, the workspace role src/security.js already enforces). Everything here layers on top of it:
--   field_roles          a named set of Jobs-lane permissions per workspace (permissions JSON: a list of keys from
--                        jobs.view, jobs.edit, money.view, money.edit, time.edit, documents.view, documents.edit, admin)
--   field_user_roles     which field role a user holds (one per user; owner and admin never need one, they hold every key)
--   field_user_groups    named groups of users (a crew), field_user_group_members its members
--   field_job_assignments a user or a group on a job with a role label (lead | crew | sales)
--   field_collaborators  external people on a job (sub, supplier, adjuster, inspector, other): a card, never a login
-- users.deactivated_at: a deactivated login is refused at /login and by every session check (src/auth.js); the
-- deactivation also bumps users.session_version so open sessions end on their next request. The row and its
-- history stay. workspace_invitations.field_role_id carries the field role an invited person gets on accepting.
-- Every statement is replay-safe (CREATE TABLE IF NOT EXISTS; ADD COLUMN is skipped by the runner when present).
CREATE TABLE IF NOT EXISTS field_roles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  permissions JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_roles_name (workspace_id, name)
);
CREATE TABLE IF NOT EXISTS field_user_roles (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  role_id BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_user_roles_user (workspace_id, user_id),
  INDEX idx_field_user_roles_role (role_id)
);
CREATE TABLE IF NOT EXISTS field_user_groups (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_user_groups_name (workspace_id, name)
);
CREATE TABLE IF NOT EXISTS field_user_group_members (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  group_id BIGINT NOT NULL,
  user_id INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_group_member (group_id, user_id),
  INDEX idx_field_group_members_user (user_id)
);
CREATE TABLE IF NOT EXISTS field_job_assignments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  user_id INT NULL,
  group_id BIGINT NULL,
  role_label VARCHAR(40) NOT NULL DEFAULT 'crew',
  assigned_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_job_assignments_job (job_id, id),
  INDEX idx_field_job_assignments_user (workspace_id, user_id),
  INDEX idx_field_job_assignments_group (workspace_id, group_id)
);
CREATE TABLE IF NOT EXISTS field_collaborators (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(254) NULL,
  phone VARCHAR(40) NULL,
  company VARCHAR(120) NOT NULL DEFAULT '',
  kind ENUM('sub','supplier','adjuster','inspector','other') NOT NULL DEFAULT 'other',
  notes VARCHAR(2000) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_field_collaborators_job (job_id, id)
);
ALTER TABLE users ADD COLUMN deactivated_at DATETIME NULL;
ALTER TABLE workspace_invitations ADD COLUMN field_role_id BIGINT NULL;
