-- resumable
-- 304_agency_core.sql (GHL parity wave 2, lane 15). Agency / sub-account tenancy, white-label brand, domains, snapshots.
-- Additive only; MySQL 8 and MariaDB 10.11; no ENGINE / CHARSET / COLLATE. One ADD COLUMN / ADD INDEX per statement and
-- CREATE TABLE IF NOT EXISTS, so a replay after a crash is safe.
--
-- workspaces.is_agency: the workspace owner switched agency mode on (allowed only on a plan with whiteLabel, src/plans.js).
-- workspaces.parent_workspace_id: the agency a sub-account belongs to (NULL = stand-alone). Only an agency's own owner or
--   admin can set it, through src/agency/accounts.js; a sub-account can never name a parent itself.
-- agency_brand: one row per agency. Applied to the agency's sub-accounts and to the login page served on its verified domain.
--   colours are #rrggbb only (validated in code); logo_url is an https URL (validated in code), never inlined.
-- workspace_domains: a domain a workspace claims (purpose app = white-label login/app, site, email). Ownership is proven by a
--   TXT record _rankhub-verify.<domain> = verify_token; verified_at is set only by a successful DNS lookup. Pointing the domain
--   at the server (CNAME + TLS) is an operator step and is not recorded here.
-- agency_snapshots.payload: JSON of configuration only (pipelines, stages, custom fields/values, tag colours, templates,
--   calendars, forms, workflows). Never contacts, conversations, documents, payments or any credential (src/agency/snapshots.js
--   exports from a fixed allow-list of tables).
-- agency_snapshot_links: share link. Only the SHA-256 of the token is stored. sections limits what a link can load.
-- agency_snapshot_loads: workspace_id = the owning agency (a load by share link names the agency that owns the snapshot);
--   every load (who, where, mode, counts); "push update" re-applies the newest version to earlier targets.
-- agency_snapshot_perms: which agency members may create / share / load snapshots (the owner always can).
-- agency_transfers: workspace_id = the offering agency. An agency offers a sub-account to another agency; the receiving agency's owner accepts with the token.
ALTER TABLE workspaces ADD COLUMN is_agency TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE workspaces ADD COLUMN parent_workspace_id INT NULL;
ALTER TABLE workspaces ADD INDEX idx_workspaces_parent (parent_workspace_id);
CREATE TABLE IF NOT EXISTS agency_brand (
  workspace_id INT NOT NULL PRIMARY KEY,
  brand_name VARCHAR(60) NOT NULL DEFAULT '',
  logo_url VARCHAR(500) NOT NULL DEFAULT '',
  primary_color CHAR(7) NOT NULL DEFAULT '',
  accent_color CHAR(7) NOT NULL DEFAULT '',
  support_email VARCHAR(191) NOT NULL DEFAULT '',
  hide_powered_by TINYINT(1) NOT NULL DEFAULT 0,
  updated_by INT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS workspace_domains (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  domain VARCHAR(190) NOT NULL,
  purpose VARCHAR(8) NOT NULL DEFAULT 'app',
  verify_token CHAR(32) NOT NULL,
  verified_at DATETIME NULL,
  last_check_at DATETIME NULL,
  last_check_note VARCHAR(190) NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_workspace_domains_domain (domain),
  INDEX idx_workspace_domains_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS agency_snapshots (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  source_workspace_id INT NULL,
  source_project_id INT NULL,
  version INT NOT NULL DEFAULT 1,
  sections VARCHAR(255) NOT NULL DEFAULT '',
  counts TEXT NULL,
  payload LONGTEXT NOT NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_agency_snapshots_ws (workspace_id)
);
CREATE TABLE IF NOT EXISTS agency_snapshot_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  snapshot_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  sections VARCHAR(255) NOT NULL DEFAULT '',
  max_uses INT NOT NULL DEFAULT 0,
  uses INT NOT NULL DEFAULT 0,
  expires_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_snapshot_links_hash (token_hash),
  INDEX idx_snapshot_links_snap (snapshot_id)
);
CREATE TABLE IF NOT EXISTS agency_snapshot_loads (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  snapshot_id BIGINT NOT NULL,
  snapshot_version INT NOT NULL,
  target_workspace_id INT NOT NULL,
  target_project_id INT NOT NULL,
  via VARCHAR(8) NOT NULL DEFAULT 'agency',
  sections VARCHAR(255) NOT NULL DEFAULT '',
  result TEXT NULL,
  loaded_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_snapshot_loads_snap (snapshot_id),
  INDEX idx_snapshot_loads_target (target_workspace_id, target_project_id)
);
CREATE TABLE IF NOT EXISTS agency_snapshot_perms (
  workspace_id INT NOT NULL,
  user_id INT NOT NULL,
  can_create TINYINT(1) NOT NULL DEFAULT 0,
  can_share TINYINT(1) NOT NULL DEFAULT 0,
  can_load TINYINT(1) NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE TABLE IF NOT EXISTS agency_transfers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  sub_workspace_id INT NOT NULL,
  workspace_id INT NOT NULL,
  to_agency_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'offered',
  offered_by INT NULL,
  expires_at DATETIME NOT NULL,
  resolved_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_agency_transfers_hash (token_hash),
  INDEX idx_agency_transfers_sub (sub_workspace_id)
);
