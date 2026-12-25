-- 160_concierge_core.sql (Concierge Plan A, 2026-10-07): the move, the referral record the TrnKey parity map hangs on.
-- resumable
-- Spec: docs/superpowers/specs/2026-10-07-concierge-app-design.md (Data model "160_concierge_core.sql").
-- concierge_partners    a pair of workspaces that refer to each other (Plan C writes it). A same-workspace pair needs no
--                       row. status invited | active | paused. invite_token_hash = sha256 of the copied invite link.
-- concierge_moves       one client's move. from_* = the referring side (a realty project), to_* = the provider side
--                       (a repair project). client_role buyer | seller | renter. stage pre_listing | post_inspection |
--                       before_closing | after_moving. status open | completed | cancelled. job_id = the provider's
--                       Concierge job, made when the first request is accepted. provider_opportunity_id = the deal Refer
--                       made in the provider project: not in the spec's column list, added so the job links that deal
--                       instead of the journey sync making a second one (src/journey-sync.js afterJobChange).
--                       cobrand_* = the referring project's brand at Refer time. portal_token is NOT NULL (made at
--                       Refer) because it sits in a UNIQUE key; the client portal itself is Plan B.
-- concierge_move_log    what happened on a move. Both sides read it and it never carries money. kind created | stage |
--                       dates | request | item | work_order | invoice | itinerary | escalation | portal | cancel.
-- Every statement is CREATE TABLE IF NOT EXISTS, so a replay is a no-op. No CHARACTER SET or COLLATE here
-- (test/schema.collation.test.js). No nullable column sits in a UNIQUE key.
CREATE TABLE IF NOT EXISTS concierge_partners (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  from_workspace_id INT NOT NULL,
  to_workspace_id INT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'invited',
  invite_token_hash CHAR(64) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  accepted_at DATETIME(3) NULL,
  UNIQUE KEY uq_concierge_partners_pair (from_workspace_id, to_workspace_id)
);
CREATE TABLE IF NOT EXISTS concierge_moves (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  from_workspace_id INT NOT NULL,
  from_project_id INT NOT NULL,
  referrer_user_id INT NULL,
  contact_id BIGINT NOT NULL,
  to_workspace_id INT NOT NULL,
  to_project_id INT NOT NULL,
  provider_contact_id BIGINT NOT NULL,
  provider_opportunity_id BIGINT NULL,
  job_id BIGINT NULL,
  assignee_user_id INT NULL,
  client_role VARCHAR(8) NOT NULL DEFAULT 'buyer',
  address VARCHAR(300) NOT NULL,
  city VARCHAR(80) NOT NULL DEFAULT '',
  state CHAR(2) NOT NULL DEFAULT '',
  zip VARCHAR(10) NOT NULL DEFAULT '',
  inspection_date DATE NULL,
  under_contract_date DATE NULL,
  closing_date DATE NULL,
  possession_date DATE NULL,
  stage VARCHAR(16) NOT NULL DEFAULT 'pre_listing',
  status VARCHAR(10) NOT NULL DEFAULT 'open',
  escalated_at DATETIME(3) NULL,
  escalated_reason VARCHAR(300) NOT NULL DEFAULT '',
  cobrand_name VARCHAR(160) NOT NULL DEFAULT '',
  cobrand_logo TEXT NULL,
  cobrand_color CHAR(7) NOT NULL DEFAULT '',
  portal_token CHAR(32) NOT NULL,
  portal_revoked_at DATETIME(3) NULL,
  itinerary_document_id BIGINT NULL,
  itinerary_rendered_for DATE NULL,
  revision INT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  cancelled_at DATETIME(3) NULL,
  UNIQUE KEY uq_concierge_moves_portal (portal_token),
  KEY idx_concierge_moves_from (from_workspace_id, from_project_id, status),
  KEY idx_concierge_moves_to (to_workspace_id, to_project_id, status),
  KEY idx_concierge_moves_job (job_id)
);
CREATE TABLE IF NOT EXISTS concierge_move_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  move_id BIGINT NOT NULL,
  actor_workspace_id INT NOT NULL,
  actor_user_id INT NULL,
  kind VARCHAR(16) NOT NULL,
  text VARCHAR(500) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_concierge_move_log_move (move_id, id)
);
