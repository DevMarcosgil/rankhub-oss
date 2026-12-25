-- 246_field_sub_bidding.sql (Field sub bidding: scope packages, invites, no-login bid portal, leveling, award; 2026-10-17).
-- Spec: docs/program/research-buildingconnected-planhub-2026-10-08.md items M1-M8. Lane migration number 246; 247 and 248 belong to other lanes.
-- resumable
-- field_sub_directory  the office's own list of subcontractors to invite: contact, trades (comma list, lower case), a map point and
--                      service radius in miles (lat/lng typed; no point = distance unknown), and vendor_id = the books_vendors row whose
--                      insurance certificate (coi_expires_on), license and W-9 decide the compliance badge (0 = not linked, shown as unknown).
-- field_scope_packages one bid package on a job: trade, what is wanted, how the office wants it done, terms, bid due date, job-walk date.
--                      status draft|open|closed|awarded. awarded_bid_id / work_order_id are filled by the one-click award.
-- field_scope_items    the package checklist. kind base = scope every bidder must price; kind alternate = an optional add or deduct.
-- field_scope_files    photos and documents of the job attached to a package (kind photo|document, ref_id = field_photos / field_documents id).
-- field_scope_invites  one row per invited sub per package. The portal link /share/bid/<token> is NEVER stored: token_hash is the
--                      SHA-256 of the 32-hex token (shown once to the office, mailed once when the outbound email switch is on).
--                      status invited|viewed|will_bid|declined|bid_in|awarded|not_awarded. email_status none|queued|sent|blocked|failed.
-- field_scope_bids     the sub's bid: base_bid_cents (integer cents), lead_time_days, note. One live bid per invite (UNIQUE invite_id),
--                      a resubmit replaces it and bumps revision. status submitted|awarded|not_awarded.
-- field_scope_bid_items one line per package item: included (1/0 for base scope) and price_cents (alternates: signed add/deduct; base: 0).
-- Money is BIGINT cents. No CHARACTER SET / COLLATE (test/schema.collation.test.js). One statement per object.
CREATE TABLE IF NOT EXISTS field_sub_directory (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  company VARCHAR(120) NOT NULL DEFAULT '',
  email VARCHAR(254) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  trades VARCHAR(255) NOT NULL DEFAULT '',
  lat DECIMAL(9,6) NULL,
  lng DECIMAL(9,6) NULL,
  radius_mi INT NOT NULL DEFAULT 0,
  vendor_id BIGINT NOT NULL DEFAULT 0,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_sub_directory_scope (workspace_id, project_id, archived_at)
);
CREATE TABLE IF NOT EXISTS field_scope_packages (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  job_id BIGINT NOT NULL,
  title VARCHAR(160) NOT NULL,
  trade VARCHAR(60) NOT NULL DEFAULT '',
  description TEXT NULL,
  how_to TEXT NULL,
  terms TEXT NULL,
  due_at DATETIME NULL,
  walk_at DATETIME NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  awarded_bid_id BIGINT NULL,
  work_order_id BIGINT NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_field_scope_packages_job (workspace_id, project_id, job_id)
);
CREATE TABLE IF NOT EXISTS field_scope_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  package_id BIGINT NOT NULL,
  position INT NOT NULL DEFAULT 0,
  kind VARCHAR(10) NOT NULL DEFAULT 'base',
  label VARCHAR(200) NOT NULL,
  INDEX idx_field_scope_items_pkg (workspace_id, package_id, position)
);
CREATE TABLE IF NOT EXISTS field_scope_files (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  package_id BIGINT NOT NULL,
  kind VARCHAR(10) NOT NULL,
  ref_id BIGINT NOT NULL,
  UNIQUE KEY uq_field_scope_files (package_id, kind, ref_id),
  INDEX idx_field_scope_files_scope (workspace_id, project_id, package_id)
);
CREATE TABLE IF NOT EXISTS field_scope_invites (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  package_id BIGINT NOT NULL,
  sub_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'invited',
  email_status VARCHAR(10) NOT NULL DEFAULT 'none',
  email_detail VARCHAR(200) NOT NULL DEFAULT '',
  decline_reason VARCHAR(500) NOT NULL DEFAULT '',
  views INT NOT NULL DEFAULT 0,
  viewed_at DATETIME(3) NULL,
  responded_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_scope_invites_token (token_hash),
  UNIQUE KEY uq_field_scope_invites_sub (package_id, sub_id),
  INDEX idx_field_scope_invites_scope (workspace_id, project_id, package_id)
);
CREATE TABLE IF NOT EXISTS field_scope_bids (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  package_id BIGINT NOT NULL,
  invite_id BIGINT NOT NULL,
  base_bid_cents BIGINT NOT NULL DEFAULT 0,
  lead_time_days INT NULL,
  note VARCHAR(2000) NOT NULL DEFAULT '',
  status VARCHAR(12) NOT NULL DEFAULT 'submitted',
  revision INT NOT NULL DEFAULT 1,
  submitted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_field_scope_bids_invite (invite_id),
  INDEX idx_field_scope_bids_scope (workspace_id, project_id, package_id)
);
CREATE TABLE IF NOT EXISTS field_scope_bid_items (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  bid_id BIGINT NOT NULL,
  item_id BIGINT NOT NULL,
  included TINYINT NOT NULL DEFAULT 1,
  price_cents BIGINT NOT NULL DEFAULT 0,
  UNIQUE KEY uq_field_scope_bid_items (bid_id, item_id),
  INDEX idx_field_scope_bid_items_scope (workspace_id, project_id, bid_id)
);
