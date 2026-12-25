-- resumable
-- Ad Manager (GHL parity wave 2, lane 13, 2026-10-19). Additive and replay-safe: CREATE TABLE IF NOT EXISTS only, no
-- data statements, no CHARACTER SET / COLLATE (test/schema.collation.test.js).
-- Nothing here spends money. A campaign is a draft in our tables; sending it to Meta or Google needs the platform's
-- credentials and creates every object PAUSED. There is no code path that activates one.
--
-- ad_campaigns
--   platform  meta | google
--   spec      JSON: the campaign / ad sets / ads (Meta) or budget / ad groups / ads (Google), validated by src/ads/*.js
--   status    draft | submitted | failed
--   external_ids  JSON ids the platform returned, set only after a real submit
CREATE TABLE IF NOT EXISTS ad_campaigns (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  platform VARCHAR(8) NOT NULL,
  name VARCHAR(120) NOT NULL,
  objective VARCHAR(40) NOT NULL DEFAULT '',
  daily_budget_cents INT NOT NULL DEFAULT 0,
  spec MEDIUMTEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  external_ids TEXT NULL,
  error VARCHAR(500) NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_ad_campaigns (workspace_id, project_id, platform, status)
);

-- Instant lead forms drafted here and created on the Facebook Page when the page token allows it.
CREATE TABLE IF NOT EXISTS ad_lead_forms (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  spec TEXT NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'draft',
  external_id VARCHAR(191) NULL,
  error VARCHAR(500) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_ad_lead_forms (workspace_id, project_id)
);

-- Conversion events to report back to an ad platform (Meta Conversions API, Google offline conversions).
-- user_data is already hashed (sha256 of normalised email and phone); the raw values are never stored here.
--   status  queued | sent | failed
CREATE TABLE IF NOT EXISTS ad_conversions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  platform VARCHAR(8) NOT NULL,
  event_name VARCHAR(80) NOT NULL,
  event_id VARCHAR(80) NOT NULL,
  event_time DATETIME NOT NULL,
  contact_id BIGINT NULL,
  value_cents INT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'USD',
  user_data TEXT NOT NULL,
  click_id VARCHAR(255) NULL,
  status VARCHAR(8) NOT NULL DEFAULT 'queued',
  error VARCHAR(500) NULL,
  sent_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_ad_conversion (project_id, platform, event_id),
  INDEX idx_ad_conversions (workspace_id, project_id, platform, status)
);
