-- resumable
-- GHL parity lane 12 (2026-10-19), Email marketing: scheduling, batches, Smart Send, A/B subject tests, resend to unopened,
-- pause/resume/cancel, UTM tags, spintax, RSS campaigns, bounce records and the sending health row. Additive.
--   crm_campaigns.send_mode       now | schedule | smart (Smart Send picks the hour from the last 60 days of opens)
--   crm_campaigns.run_status      '' (not started) | scheduled | sending | paused | cancelled | done
--   crm_campaigns.scheduled_at    when the first release is due (UTC); next_release_at is the next batch; released_count so far
--   crm_campaigns.batch_size/batch_gap_min  0 = everything at once, otherwise that many messages every N minutes
--   crm_campaigns.utm_json        {source,medium,campaign,term,content} added to every web link when drafts are rendered
--   crm_campaigns.spintax         1 = {a|b} groups are resolved per recipient when drafts are prepared
--   crm_campaigns.resend_of_id    a campaign made by "Resend to unopened": its audience is the unopened part of that one
--   crm_campaigns.ab_*            the test (subjects, share, wait, metric), its state (testing | decided), when it is decided, the winner
--   crm_messages.ab_variant       which subject this message carried
--   crm_messages.bounce_*         hard | soft | complaint, when, and the reason
--   crm_email_bounces             one row per bounce or complaint (our SMTP refusal, a bounce notice in the mailbox, or by hand)
--   crm_email_health              per workspace: auto DND on bounce, strikes and the pause that bounce rates earned
--   crm_rss_campaigns             a feed that makes a campaign from new items (the campaign is a draft unless auto send is on)
ALTER TABLE crm_campaigns ADD COLUMN send_mode VARCHAR(8) NOT NULL DEFAULT 'now';
ALTER TABLE crm_campaigns ADD COLUMN run_status VARCHAR(10) NOT NULL DEFAULT '';
ALTER TABLE crm_campaigns ADD COLUMN scheduled_at DATETIME NULL;
ALTER TABLE crm_campaigns ADD COLUMN batch_size INT NOT NULL DEFAULT 0;
ALTER TABLE crm_campaigns ADD COLUMN batch_gap_min INT NOT NULL DEFAULT 0;
ALTER TABLE crm_campaigns ADD COLUMN next_release_at DATETIME NULL;
ALTER TABLE crm_campaigns ADD COLUMN released_count INT NOT NULL DEFAULT 0;
ALTER TABLE crm_campaigns ADD COLUMN utm_json VARCHAR(500) NOT NULL DEFAULT '';
ALTER TABLE crm_campaigns ADD COLUMN spintax TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_campaigns ADD COLUMN resend_of_id BIGINT NULL;
ALTER TABLE crm_campaigns ADD COLUMN ab_json VARCHAR(1500) NOT NULL DEFAULT '';
ALTER TABLE crm_campaigns ADD COLUMN ab_state VARCHAR(8) NOT NULL DEFAULT '';
ALTER TABLE crm_campaigns ADD COLUMN ab_decide_at DATETIME NULL;
ALTER TABLE crm_campaigns ADD COLUMN ab_winner TINYINT NULL;
ALTER TABLE crm_campaigns ADD INDEX idx_crm_campaigns_run (run_status, next_release_at);
ALTER TABLE crm_messages ADD COLUMN ab_variant TINYINT NULL;
ALTER TABLE crm_messages ADD COLUMN bounce_type VARCHAR(10) NOT NULL DEFAULT '';
ALTER TABLE crm_messages ADD COLUMN bounced_at DATETIME NULL;
ALTER TABLE crm_messages ADD COLUMN bounce_reason VARCHAR(255) NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS crm_email_bounces (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  contact_id BIGINT NULL,
  message_id BIGINT NULL,
  address VARCHAR(254) NOT NULL,
  kind VARCHAR(10) NOT NULL,
  status_code VARCHAR(12) NOT NULL DEFAULT '',
  reason VARCHAR(255) NOT NULL DEFAULT '',
  source VARCHAR(8) NOT NULL DEFAULT 'smtp',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_bounce_addr (workspace_id, address, created_at),
  INDEX idx_crm_bounce_ws (workspace_id, created_at)
);
CREATE TABLE IF NOT EXISTS crm_email_health (
  workspace_id INT NOT NULL PRIMARY KEY,
  auto_dnd_on_bounce TINYINT NOT NULL DEFAULT 1,
  strikes INT NOT NULL DEFAULT 0,
  last_strike_at DATETIME NULL,
  suspended_until DATETIME NULL,
  suspend_reason VARCHAR(200) NOT NULL DEFAULT '',
  warned_at DATETIME NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);
CREATE TABLE IF NOT EXISTS crm_rss_campaigns (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(120) NOT NULL,
  feed_url VARCHAR(500) NOT NULL,
  subject VARCHAR(200) NOT NULL,
  list_id BIGINT NULL,
  max_items INT NOT NULL DEFAULT 5,
  every_hours INT NOT NULL DEFAULT 24,
  auto_send TINYINT NOT NULL DEFAULT 0,
  status VARCHAR(8) NOT NULL DEFAULT 'active',
  last_checked_at DATETIME NULL,
  last_guids TEXT NULL,
  last_error VARCHAR(255) NOT NULL DEFAULT '',
  last_campaign_id BIGINT NULL,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_rss (workspace_id, project_id, status)
);
