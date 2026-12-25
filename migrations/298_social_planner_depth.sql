-- resumable
-- Social Planner depth (GHL parity wave 2, lane 13, 2026-10-19). Additive and replay-safe: ALTER ... ADD COLUMN and
-- CREATE TABLE IF NOT EXISTS only, no data statements, no CHARACTER SET / COLLATE (test/schema.collation.test.js).
--
-- social_posts gets (all nullable, no backfill; an old row keeps NULL and behaves as before):
--   group_id        one compose that fans out to several networks shares a group id (per-channel customised posts)
--   approval_status pending | approved | rejected; NULL = no approval was asked for
--   planned_at      the time the author wanted; scheduled_at is only set once the post is approved
--   story           1 = Facebook / Instagram Story format
--   recurrence_id   the social_recurrences row that produced this child post
--   queue_id        the social_queues row this post waits in (status 'queued' until a slot is assigned)
--   rss_feed_id     the feed this draft came from
--   created_by      user id of the author
ALTER TABLE social_posts ADD COLUMN group_id VARCHAR(40) NULL;
ALTER TABLE social_posts ADD COLUMN approval_status VARCHAR(10) NULL;
ALTER TABLE social_posts ADD COLUMN planned_at DATETIME NULL;
ALTER TABLE social_posts ADD COLUMN story TINYINT NOT NULL DEFAULT 0;
ALTER TABLE social_posts ADD COLUMN recurrence_id BIGINT NULL;
ALTER TABLE social_posts ADD COLUMN queue_id BIGINT NULL;
ALTER TABLE social_posts ADD COLUMN rss_feed_id BIGINT NULL;
ALTER TABLE social_posts ADD COLUMN created_by INT NULL;
-- A recurrence cannot write the same child twice (the sweep runs every 15 minutes); planned_at is the occurrence time.
ALTER TABLE social_posts ADD UNIQUE KEY uq_social_recur_child (recurrence_id, channel, planned_at);

-- Evergreen posts that repeat daily, weekly, monthly or yearly. Children are plain social_posts rows written up to
-- 21 days ahead; editing the parent rewrites the children that have not gone out yet.
CREATE TABLE IF NOT EXISTS social_recurrences (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  body TEXT NOT NULL,
  media_url VARCHAR(1000) NULL,
  channels VARCHAR(255) NOT NULL,
  freq VARCHAR(8) NOT NULL,
  every_n SMALLINT NOT NULL DEFAULT 1,
  start_at DATETIME NOT NULL,
  until_at DATETIME NULL,
  active TINYINT NOT NULL DEFAULT 1,
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  INDEX idx_social_recur (workspace_id, project_id, active)
);

-- Category queues: posts wait in a queue and take the next free time slot.
--   slots   JSON [{ "dow": 0-6 (0 = Sunday, UTC), "time": "HH:MM" }]
CREATE TABLE IF NOT EXISTS social_queues (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  name VARCHAR(80) NOT NULL,
  slots TEXT NOT NULL,
  channels VARCHAR(255) NOT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_social_queue (workspace_id, project_id, active)
);

-- RSS / Atom feeds that draft a post for each new item. seen_hash stores sha256 of each item guid so an item is drafted once.
CREATE TABLE IF NOT EXISTS social_rss_feeds (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  url VARCHAR(1000) NOT NULL,
  channels VARCHAR(255) NOT NULL,
  needs_approval TINYINT NOT NULL DEFAULT 1,
  active TINYINT NOT NULL DEFAULT 1,
  baselined TINYINT NOT NULL DEFAULT 0,
  last_checked_at DATETIME NULL,
  last_error VARCHAR(300) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_social_rss (workspace_id, project_id, active)
);
CREATE TABLE IF NOT EXISTS social_rss_seen (
  feed_id BIGINT NOT NULL,
  workspace_id INT NOT NULL,
  seen_hash CHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (feed_id, seen_hash)
);

-- Comments inbox: comments left on the project's posts on a network. One row per network comment.
CREATE TABLE IF NOT EXISTS social_comments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  network VARCHAR(16) NOT NULL,
  post_external_id VARCHAR(191) NOT NULL DEFAULT '',
  external_id VARCHAR(191) NOT NULL,
  author_id VARCHAR(191) NOT NULL DEFAULT '',
  author_name VARCHAR(160) NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  commented_at DATETIME NULL,
  contact_id BIGINT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'new',
  reply_draft TEXT NULL,
  replied_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_social_comment (project_id, network, external_id),
  INDEX idx_social_comments (workspace_id, project_id, status, commented_at)
);

-- Statistics read from a network's own API. One row per (scope, ref, metric) per fetch; the newest fetch wins on read.
--   scope 'page' (ref = '') or 'post' (ref = the network's post id)
CREATE TABLE IF NOT EXISTS social_stats (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  network VARCHAR(16) NOT NULL,
  scope VARCHAR(6) NOT NULL,
  ref VARCHAR(191) NOT NULL DEFAULT '',
  metric VARCHAR(80) NOT NULL,
  value DOUBLE NOT NULL,
  fetched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_social_stats (workspace_id, project_id, network, scope, fetched_at)
);

-- Inbound webhook endpoints for networks: POST /hooks/social/<token>. kind: meta (comments + leadgen, signed with the
-- app secret) or google_lead (Google Ads lead form webhook, checked with the google_key).
--   secret_sealed  vault-sealed JSON: { appSecret } for meta, { googleKey } for google_lead
CREATE TABLE IF NOT EXISTS social_hooks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  token CHAR(32) NOT NULL,
  kind VARCHAR(12) NOT NULL,
  name VARCHAR(80) NOT NULL,
  secret_sealed TEXT NULL,
  active TINYINT NOT NULL DEFAULT 1,
  received_count INT NOT NULL DEFAULT 0,
  last_received_at DATETIME NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_social_hook_token (token),
  INDEX idx_social_hooks (workspace_id, project_id)
);
