-- 809_concierge_referrals.sql (Concierge TrnKey parity, 2026-12-14): the cross-workspace referral record the
-- TrnKey parity map (docs/program/parity-trnkey-2026-10-07.md, row "Client registration") hangs on.
-- resumable
-- concierge_referrals  one partner referral of a client to a provider workspace. workspace_id/project_id = the
--                      receiving (provider) side that owns the record day to day; source_* = the referring
--                      partner workspace/project when there is one (NULL for a public /concierge intake).
--                      client_role buyer | seller | renter | resident | investor | commercial (parity CSV
--                      "Who it serves" + the 614 CLIENT_ROLES). journey_status submitted | assigned |
--                      scheduled | in_progress | completed | canceled; completed and canceled are terminal.
--                      referrer_* = the "Who referred you" capture (parity CSV Intake row): the partner gets
--                      credit by name, email and company, matched or not to a workspace.
--                      partner_token_* follows the Mig-253 family: only the SHA-256 hash is stored, the hint is
--                      the LAST 6 characters (CHAR(6)), expiry + revoked_at, fail-closed everywhere else.
--                      snapshot_notes is stored access-code-scrubbed (src/concierge/referrals.js scrubAccessCodes):
--                      no door/gate/lockbox code ever lands in the shared snapshot. No price or cost column
--                      exists on this table by design: nothing here invents money.
-- Every statement is CREATE TABLE IF NOT EXISTS, so a replay is a no-op. No CHARACTER SET or COLLATE here
-- (test/schema.collation.test.js). No nullable column sits in a UNIQUE key besides the token hash, which is
-- NOT NULL on every row (a referral always mints its partner token at create).
CREATE TABLE IF NOT EXISTS concierge_referrals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  source_workspace_id INT NULL,
  source_project_id INT NULL,
  target_workspace_id INT NULL,
  target_project_id INT NULL,
  client_role VARCHAR(16) NOT NULL DEFAULT 'buyer',
  client_name VARCHAR(190) NOT NULL DEFAULT '',
  client_email VARCHAR(190) NOT NULL DEFAULT '',
  client_phone VARCHAR(40) NOT NULL DEFAULT '',
  property_address VARCHAR(300) NOT NULL DEFAULT '',
  property_city VARCHAR(80) NOT NULL DEFAULT '',
  property_state CHAR(2) NOT NULL DEFAULT '',
  property_zip VARCHAR(10) NOT NULL DEFAULT '',
  snapshot_notes TEXT NULL,
  inspection_date DATE NULL,
  under_contract_date DATE NULL,
  closing_date DATE NULL,
  possession_date DATE NULL,
  referrer_name VARCHAR(160) NULL,
  referrer_email VARCHAR(190) NULL,
  referrer_company VARCHAR(160) NULL,
  cobrand_name VARCHAR(160) NOT NULL DEFAULT '',
  cobrand_logo TEXT NULL,
  cobrand_color CHAR(7) NOT NULL DEFAULT '',
  journey_status VARCHAR(16) NOT NULL DEFAULT 'submitted',
  source_kind VARCHAR(10) NOT NULL DEFAULT 'staff',
  partner_token_hash CHAR(64) NOT NULL,
  partner_token_hint CHAR(6) NOT NULL,
  partner_token_expires_at DATETIME(3) NOT NULL,
  partner_token_revoked_at DATETIME(3) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_concierge_referrals_token (partner_token_hash),
  KEY idx_concierge_referrals_scope (workspace_id, project_id, journey_status),
  KEY idx_concierge_referrals_source (source_workspace_id, journey_status),
  KEY idx_concierge_referrals_referrer (referrer_email)
);
