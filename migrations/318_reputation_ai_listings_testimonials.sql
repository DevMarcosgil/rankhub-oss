-- resumable
-- Reputation, the rest (GHL parity wave 2, lane 18, 2026-10-19). Additive and replay-safe: one ADD COLUMN per statement and
-- CREATE TABLE IF NOT EXISTS. No data statements. No CHARACTER SET / COLLATE (test/schema.collation.test.js).
--   crm_reviews.reply_source / reply_agent_id / reply_drafted_at   a reply draft written by an AI agent (never approved or posted by it)
--   crm_review_summaries    the latest AI summary of the reviews (shown on Reputation and in the summary widget layout)
--   crm_review_agents       reply personas (tone, instructions) with optional drip mode (old unanswered reviews, a few a day)
--   crm_listing_settings    listings engine choice (Yext or Uberall), the agency's own resale price, recap schedule
--   crm_testimonial_collectors / crm_testimonials   a link that collects a customer's video link or written story
ALTER TABLE crm_reviews ADD COLUMN reply_source VARCHAR(12) NOT NULL DEFAULT '';
ALTER TABLE crm_reviews ADD COLUMN reply_agent_id BIGINT NULL;
ALTER TABLE crm_reviews ADD COLUMN reply_drafted_at DATETIME NULL;

CREATE TABLE IF NOT EXISTS crm_review_summaries (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  body TEXT NOT NULL,
  review_count INT NOT NULL DEFAULT 0,
  average_rating DECIMAL(3,2) NULL,
  model VARCHAR(60) NOT NULL DEFAULT '',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_review_summaries (workspace_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS crm_review_agents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  tone VARCHAR(40) NOT NULL DEFAULT 'warm',
  instructions VARCHAR(1500) NOT NULL DEFAULT '',
  active TINYINT(1) NOT NULL DEFAULT 1,
  drip_enabled TINYINT(1) NOT NULL DEFAULT 0,
  drip_min_age_days INT NOT NULL DEFAULT 30,
  drip_per_day INT NOT NULL DEFAULT 3,
  drip_start_hour INT NOT NULL DEFAULT 9,
  drip_end_hour INT NOT NULL DEFAULT 17,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_review_agent (project_id, name),
  INDEX idx_crm_review_agents (workspace_id, project_id, active)
);

CREATE TABLE IF NOT EXISTS crm_listing_settings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  engine VARCHAR(10) NOT NULL DEFAULT 'yext',
  resale_price_cents BIGINT NULL,
  recap_cadence VARCHAR(10) NOT NULL DEFAULT 'off',
  recap_email VARCHAR(190) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_listing_settings (project_id),
  INDEX idx_crm_listing_settings (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_testimonial_collectors (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  title VARCHAR(120) NOT NULL,
  prompt VARCHAR(500) NOT NULL DEFAULT '',
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_testimonial_token (token),
  INDEX idx_crm_testimonial_collectors (workspace_id, project_id)
);

CREATE TABLE IF NOT EXISTS crm_testimonials (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  collector_id BIGINT NOT NULL,
  name VARCHAR(160) NOT NULL,
  email VARCHAR(254) NOT NULL DEFAULT '',
  video_url VARCHAR(500) NOT NULL DEFAULT '',
  story TEXT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'pending',
  request_key CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_testimonial_key (collector_id, request_key),
  INDEX idx_crm_testimonials (workspace_id, project_id, collector_id, status)
);
