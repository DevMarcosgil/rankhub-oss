-- Migration 830: Agent Library v1 (flag AGENT_LIBRARY, src/agents/library.js). Additive only.
-- Saveable agent packages (the asset behind "hire an AI agent"), their hires into
-- projects, and the per-hire flow materialization record. Ship dark: nothing reads
-- or writes these tables while AGENT_LIBRARY is off (the plugin mounts no routes).
-- MariaDB contract per migration 725: bare ENGINE=InnoDB, no CHARSET/COLLATE,
-- workspace_id & project_id INT NOT NULL, BIGINT satellite keys, INT user keys.
--   va_agent_packages        the definition. Structured Brief (brief_json: job /
--                            facts_rule / anti_jobs / voice), tool allowlist (MCP
--                            catalog names), approval policy (reserved classes
--                            always escalate), credential scope record (review_only
--                            holds zero acting scopes), done conditions incl.
--                            does_not_count, kill criteria, flow + SOP bindings,
--                            team manifest (team_json, kind='team'). status is the
--                            LIFECYCLE (draft/armed/paused/retired), separate from
--                            the definition: edits bump version_num, lifecycle
--                            changes never do. visibility / author_workspace_id /
--                            source_package_id are the v2 (company templates) and
--                            v3 (agent market) hooks: v1 writes visibility='private',
--                            author = own workspace, source = the package a
--                            duplicate/fork came from. No market reads them yet.
--   va_agent_hires           one hire of a package into one project, with the
--                            approval policy / credential scope / kill criteria
--                            SNAPSHOTTED at hire time (later package edits never
--                            reach an existing hire) and the team manifest
--                            snapshot for team hires. Own lifecycle status.
--   va_agent_hire_flows      what a hire materialized per flow binding: the copy
--                            created in the target project (always a draft), or
--                            state='missing' with the reason — reported, never
--                            silently dropped.

CREATE TABLE IF NOT EXISTS va_agent_packages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(180) NOT NULL,
  slug VARCHAR(140) NOT NULL,
  kind ENUM('agent', 'team') NOT NULL DEFAULT 'agent',
  role VARCHAR(500) NOT NULL DEFAULT '',
  brief_json LONGTEXT NOT NULL,
  tool_allowlist_json LONGTEXT NOT NULL,
  approval_policy_json LONGTEXT NOT NULL,
  credential_scope_json LONGTEXT NOT NULL,
  done_conditions_json LONGTEXT NOT NULL,
  kill_criteria_json LONGTEXT NOT NULL,
  flow_bindings_json LONGTEXT NOT NULL,
  sop_bindings_json LONGTEXT NOT NULL,
  team_json LONGTEXT NULL,
  status ENUM('draft', 'armed', 'paused', 'retired') NOT NULL DEFAULT 'draft',
  visibility VARCHAR(24) NOT NULL DEFAULT 'private',
  author_workspace_id INT NOT NULL,
  source_package_id BIGINT NULL,
  version_num INT NOT NULL DEFAULT 1,
  created_by_user_id INT NULL,
  updated_by_user_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_vap_ws_slug (workspace_id, slug),
  KEY idx_vap_ws_status (workspace_id, status),
  KEY idx_vap_source (source_package_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_agent_hires (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  package_id BIGINT NOT NULL,
  package_version INT NOT NULL DEFAULT 1,
  status ENUM('draft', 'armed', 'paused', 'retired') NOT NULL DEFAULT 'draft',
  approval_policy_json LONGTEXT NOT NULL,
  credential_scope_json LONGTEXT NOT NULL,
  kill_criteria_json LONGTEXT NOT NULL,
  manifest_json LONGTEXT NULL,
  hired_by_user_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_vah_ws_proj (workspace_id, project_id, status),
  KEY idx_vah_package (workspace_id, package_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS va_agent_hire_flows (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  hire_id BIGINT NOT NULL,
  package_id BIGINT NOT NULL,
  source_flow_id BIGINT NOT NULL,
  source_project_id INT NOT NULL,
  label VARCHAR(180) NOT NULL DEFAULT '',
  materialized_flow_id BIGINT NULL,
  state ENUM('materialized', 'missing') NOT NULL DEFAULT 'missing',
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_vahf_hire (workspace_id, hire_id),
  KEY idx_vahf_proj (workspace_id, project_id)
) ENGINE=InnoDB;
