-- 895_pm_facility_links.sql (PM Facility Links, 2026-12-20): productizes the Beattyville facility lane for
-- Classic Property Management, dark behind PM_FACILITY_LINKS=1 (default OFF; flag OFF = every new endpoint 404).
-- Chosen number: 895 is the next free number on disk in the gate checkout (migrations run to 894 and
-- docs/MAP.md names 895 next free). 896 is deliberately NOT taken: the paid-signup lane claims it.
-- resumable
-- (a) pm_facility_links: SEPARATE token kinds for the owner-financial link (D1) and the per-worker
--     maintenance link (D4). Deliberately NOT pm_portal_links: the existing owner portal (220) is
--     money-blind by policy and its behavior is unchanged. Tokens are stored only as SHA-256 hashes
--     (src/util/token-hash.js) plus a 6-char hint; minting a link revokes the prior live link for the
--     same (property, kind, contact); a revoked token reads as no link (404).
-- (b) field_maintenance_rules gains property scoping + real due dates (D6): property_id 0 = the old
--     project-level rule (Beattyville, month precision via due_months, behavior unchanged);
--     next_due_on is the PM real due date; reminder_lead_days defaults 7 (D7); last_reminded_on
--     keeps the reminder job idempotent per due date.
-- (c) pm_facility_onboarding: the counted 7-step Classic onboarding state record (instrumentation).
-- (d) pm_facility_card_completions: completion history for PM task cards.
-- No CHARACTER SET or COLLATE here (test/schema.collation.test.js). Replaying the file is a no-op.
CREATE TABLE IF NOT EXISTS pm_facility_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  contact_id BIGINT NOT NULL DEFAULT 0,
  token_hash CHAR(64) NOT NULL,
  token_hint VARCHAR(6) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  views INT NOT NULL DEFAULT 0,
  last_viewed_at DATETIME(3) NULL,
  UNIQUE KEY uq_pm_facility_link_hash (token_hash),
  INDEX idx_pm_facility_link_scope (workspace_id, project_id, property_id, kind, contact_id, revoked_at)
);
ALTER TABLE field_maintenance_rules ADD COLUMN IF NOT EXISTS property_id BIGINT NOT NULL DEFAULT 0;
ALTER TABLE field_maintenance_rules ADD COLUMN IF NOT EXISTS next_due_on DATE NULL;
ALTER TABLE field_maintenance_rules ADD COLUMN IF NOT EXISTS reminder_lead_days INT NOT NULL DEFAULT 7;
ALTER TABLE field_maintenance_rules ADD COLUMN IF NOT EXISTS last_reminded_on DATE NULL;
CREATE TABLE IF NOT EXISTS pm_facility_onboarding (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  current_step INT NOT NULL DEFAULT 0,
  steps_json JSON NULL,
  template_key VARCHAR(40) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_pm_facility_onboarding_property (workspace_id, project_id, property_id)
);
CREATE TABLE IF NOT EXISTS pm_facility_card_completions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  property_id BIGINT NOT NULL,
  rule_id BIGINT NOT NULL,
  completed_on DATE NOT NULL,
  completed_by_name VARCHAR(120) NOT NULL DEFAULT '',
  notes VARCHAR(500) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_pm_facility_completions (workspace_id, project_id, property_id, rule_id, completed_on)
);
